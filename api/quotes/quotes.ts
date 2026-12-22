import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Inject, Injectable, NotFoundException, Param, Patch, Post, Query, Req,
} from '@nestjs/common';
import { Prisma, QuoteStatus } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { canAccess } from '../access/security';
import { Audit, auditChange, auditContext } from '../audit/recorder';
import { marginField, productInclude } from '../catalog/catalog';
import { colorLabel, colorLabelSelect, colorLine, memberSelect } from '../catalog/colors';
import { currentEnergyRate, pricingSelect } from '../catalog/pricing';
import { FileService, inlineImage } from '../files/files';
import {
  brandBlock, colorBrandsField, colorChoices, colorChoiceSelect, productColors, RankedBrands, rankedBrands, requireBrands,
} from '../production/brands';
import { extraInputsField, requireExtras } from '../production/extras';
import { matchingProductIds, orderSearch } from '../production/order-search';
import {
  machineCostOf, plateContents, PlateInput, quoteSlotRows, recipeConsumption, quoteSlotsField, quoteSlotSummary, requirePlateConsumption, requirePlateInputs, slotValues, withLoss,
} from '../production/slots';
import { ProductionOrderService, RecipeProduct, recipeProductInclude, requireManufactured, requireRecipe, scheduleQuery } from '../production/orders';
import { resolveCustomer } from '../customers/resolve';
import { SaleService } from '../sales/sales';
import { orderSale, saleFields, saleResult } from '../production/sale';
import { CompanyService, optionalText } from '../registrations/company';
import { Database, dayRange, idField, listFilter, nameField, nonnegative, parse, positive, serial, sortField, storedDecimal, symbolOf } from '../shared';
import { sumValues } from '../stock/cost';
import { BudgetRow, quoteBudget } from './budget';
import { ImportedQuote, mergeQuotes } from './import';
import { reservations } from '../stock/reservations';
import { addDays, consolidatedPrice, lineTotal, quoteActions, QuoteAction, quoteBlock, quoteStatusNames } from './rules';

const zero = new Prisma.Decimal(0);
const one = new Prisma.Decimal(1);
const detailField = z.object({
  label: z.string().trim().min(1, 'Informe o nome do detalhe').max(60, 'Use até 60 caracteres no nome do detalhe'),
  value: z.string().trim().min(1, 'Informe o valor do detalhe').max(300, 'Use até 300 caracteres no detalhe'),
});
const wholeField = (max: number, message: string) => z.number().int(message).min(1, message).max(max, message).nullable().default(null);
const expenseTitle = z.string().trim().min(1, 'Informe o título da despesa').max(120);
export const quoteFields = z.object({
  /** A registered customer, or a walk-in one typed by hand. The register lends what was not typed, and a null contact clears it. */
  customerId: idField.nullable().default(null),
  customerName: nameField.optional(),
  customerContact: z.string().trim().max(160).nullable().optional(),
  title: z.string().trim().min(1, 'Informe o título do orçamento').max(160),
  description: optionalText(2000),
  details: z.array(detailField).max(20).default([]),
  /** The plates, each with its printer, time, lost material, pieces and consumption. A quote's plates are never scheduled. */
  slots: quoteSlotsField,
  deliveryDays: wholeField(365, 'Informe o prazo em dias inteiros, de 1 a 365'),
  /** Left out on creation, the validity follows the company settings. */
  validUntil: z.iso.date().optional(),
  notes: optionalText(500),
  /** Shown to the customer, such as "50% na aprovação e 50% na entrega". */
  paymentTerms: optionalText(500),
  ...saleFields,
  items: z.array(z.object({
    productId: idField, quantity: positive, marginPercent: marginField.nullable().optional(),
    /** Price of each produced piece. */
    salePrice: positive,
    /** Of `quantity`, the pieces that come from stock, and their own price. Empty, they follow `salePrice`. */
    fromStock: nonnegative.default(new Prisma.Decimal(0)),
    stockPrice: positive.nullable().default(null),
    /** A recipe for this quote only, per piece and before losses. Left out on an edit it stays as it was, and null returns to the registered one. */
    recipe: z.object({
      inputs: z.array(z.object({ inputId: idField, quantity: nonnegative.nullable().default(null) })).max(100).default([]),
      colors: z.array(z.object({ colorInputId: idField, quantity: nonnegative.nullable().default(null) })).max(50).default([]),
    }).refine(recipe => recipe.inputs.length + recipe.colors.length > 0, 'A ficha personalizada precisa de pelo menos um insumo ou uma cor.').nullable().optional(),
    /** Packaging and other inputs outside the plates, and the expenses of this product. Both are spread over its pieces. */
    extras: extraInputsField,
    expenses: z.array(z.object({ title: expenseTitle, value: nonnegative })).max(20).default([]),
  })).min(1).max(50),
  /** Expenses of the whole quote. A charged one, such as freight, is also billed to the customer. */
  manualExpenses: z.array(z.object({ title: expenseTitle, value: nonnegative, charged: z.boolean().default(false) })).max(50).default([]),
  /** Left out on an edit, the quote keeps its brands. */
  colorBrands: colorBrandsField.optional(),
});
type QuoteData = z.infer<typeof quoteFields>;
/** SALE sells what stock already has, ORDER_SALE makes the pieces for a linked sale, and ORDER only makes them. Plates are scheduled in the order. */
const approveFields = z.object({ mode: z.enum(['SALE', 'ORDER_SALE', 'ORDER']).default('ORDER') });
const cancelFields = z.object({ reason: z.string().trim().min(3, 'Informe o motivo do cancelamento').max(500) });

/** The quotes to bring into a new order, in the order they were picked. A repeated id counts once, as in any list filter. */
const importQuery = z.object({ ids: listFilter(idField) }).transform(({ ids }) => ids ?? []).pipe(z.array(idField).min(1).max(20));

const quotePageSize = 50;
const filterField = <T extends z.ZodType>(field: T) => z.preprocess(value => value === '' ? undefined : value, field.optional());
const listFields = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  sort: sortField(['number', 'customer', 'status', 'validUntil'] as const).optional(),
  status: listFilter(z.enum(QuoteStatus)),
  from: filterField(z.iso.date()), to: filterField(z.iso.date()), search: filterField(z.string().trim().max(120)),
}).refine(({ from, to }) => !from || !to || from <= to, 'O início do período não pode ser depois do fim');
type QuoteList = z.infer<typeof listFields>;

const inputSelect = { select: { sku: true, name: true, currentCost: true, lastPurchaseExpense: true, unit: productInclude.unit } } as const;
/** What prices a product of the quote: its recipe, the linked costs, the average cost of its stock and the image. */
const quotedProduct = {
  select: {
    id: true, sku: true, name: true, active: true, imageFileId: true, salePrice: true, marginPercent: true, wastePercent: true, printMinutes: true, printerId: true,
    currentCost: true, type: { select: { isManufactured: true } }, unit: productInclude.unit, costs: pricingSelect.costs,
    recipe: { select: { inputId: true, quantity: true, input: { select: { sku: true, active: true } } } },
    colorRecipe: { select: { quantity: true, colorInput: { select: colorLabelSelect } } },
  },
} as const;
const quoteInclude = {
  printer: true, paymentMethod: true, user: { select: { name: true } }, productionOrder: { select: { id: true, number: true } }, sale: { select: { id: true, number: true } },
  customer: { select: { id: true, name: true, active: true } },
  expenses: { orderBy: { title: 'asc' } },
  items: {
    orderBy: { productId: 'asc' },
    include: {
      product: quotedProduct,
      recipeInputs: { orderBy: { inputId: 'asc' }, include: { input: { include: productInclude } } },
      recipeColors: { orderBy: { colorInputId: 'asc' }, include: { colorInput: { select: colorLabelSelect } } },
      extras: { orderBy: { inputId: 'asc' }, include: { input: inputSelect } },
      itemExpenses: { orderBy: { title: 'asc' } },
    },
  },
  colorBrands: { orderBy: { colorInputId: 'asc' }, include: { input: { select: memberSelect }, colorInput: { select: colorLabelSelect } } },
  slots: {
    orderBy: { position: 'asc' },
    include: {
      printer: true, items: { orderBy: { productId: 'asc' }, include: { product: { select: { sku: true } } } },
      inputs: { orderBy: { id: 'asc' }, include: { input: inputSelect, colorInput: { select: colorLabelSelect } } },
    },
  },
} as const;
type LoadedQuote = Prisma.QuoteGetPayload<{ include: typeof quoteInclude }>;
type Detail = z.infer<typeof detailField>;
type QuoteItemRow = LoadedQuote['items'][number];
type SlotInputRow = LoadedQuote['slots'][number]['inputs'][number];
type ProductRecipe = Pick<RecipeProduct, 'recipe' | 'colorRecipe'>;

const customRecipe = (item: Pick<QuoteItemRow, 'recipeInputs' | 'recipeColors'>) => item.recipeInputs.length + item.recipeColors.length > 0;
/** A stored line of an edited recipe keeps 0 for "no suggestion", since the column cannot be empty. */
const suggestion = (quantity: Prisma.Decimal) => quantity.gt(0) ? quantity : null;
/**
 * The quote with each product's recipe as the quote uses it: the one edited for the quote, frozen as it was saved,
 * or the registered one, which still follows the catalog until the approval. The recipe only suggests the plates' consumption.
 */
const withRecipes = (quote: LoadedQuote): LoadedQuote => ({
  ...quote,
  items: quote.items.map(item => customRecipe(item) ? {
    ...item,
    product: {
      ...item.product,
      recipe: item.recipeInputs.map(row => ({ inputId: row.inputId, quantity: suggestion(row.quantity), input: row.input })),
      colorRecipe: item.recipeColors.map(row => ({ quantity: suggestion(row.quantity), colorInput: row.colorInput })),
    },
  } : item),
});
const recipeText = (item: QuoteItemRow) => [
  ...item.recipeInputs.map(row => row.input.sku + ' × ' + (suggestion(row.quantity)?.toFixed() ?? '—')),
  ...item.recipeColors.map(row => colorLabel(row.colorInput) + ' × ' + (suggestion(row.quantity)?.toFixed() ?? '—')),
].join(', ');

const day = (value: Date) => value.toISOString().slice(0, 10);
const brazilToday = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const quoteFee = (quote: LoadedQuote) => quote.feePercent ?? quote.paymentMethod?.feePercent ?? new Prisma.Decimal(0);
const chargedTotal = (quote: LoadedQuote) => sumValues(quote.expenses.filter(row => row.charged).map(row => row.value));
/** The sale as the customer sees it: each line at its consolidated total, the charged expenses after the discount. */
const quoteSale = (quote: LoadedQuote) =>
  orderSale(quote.items.map(item => ({ quantity: one, salePrice: lineTotal(item) })), quote.discountPercent, quoteFee(quote), chargedTotal(quote));

type CostRow = BudgetRow;

/** One consumption of a plate, priced: an exact input at its average, a color at its chosen brand or at the average of its brands. */
function slotCostRow(quote: LoadedQuote, row: SlotInputRow, lossPercent: Prisma.Decimal, colors: RankedBrands['colors']): CostRow {
  const planned = withLoss(row.quantity, lossPercent);
  if (row.colorInput) {
    const brand = quote.colorBrands.find(choice => choice.colorInputId === row.colorInput!.id)?.input;
    if (brand) return {
      productId: row.productId, inputId: brand.id, familyId: brand.unit.familyId, unitCost: brand.currentCost, sku: brand.sku, unitExpense: brand.lastPurchaseExpense, planned,
    };
    const { unitCost, unitExpense } = colorLine(colors.get(row.colorInput.id) ?? []);
    return { productId: row.productId, inputId: row.colorInput.id, familyId: row.colorInput.familyId, unitCost, sku: colorLabel(row.colorInput), unitExpense, planned };
  }
  const input = row.input!;
  return {
    productId: row.productId, inputId: row.inputId!, familyId: input.unit.familyId, unitCost: input.currentCost, sku: input.sku, unitExpense: input.lastPurchaseExpense, planned,
  };
}

/** The quote's live cost, from the pure budget: plates priced row by row, products with their extras, expenses and stock. */
const budgetOf = (quote: LoadedQuote, { energyRate, colors }: QuotePricing) => quoteBudget({
  plates: quote.slots.map(slot => ({
    items: slot.items, minutes: slot.minutes, machineCost: machineCostOf(slot.printer, energyRate, slot.minutes),
    rows: slot.inputs.map(row => slotCostRow(quote, row, slot.lossPercent, colors)),
  })),
  items: quote.items.map(item => ({
    productId: item.productId, sku: item.product.sku, quantity: item.quantity, fromStock: item.fromStock, currentCost: item.product.currentCost,
    marginPercent: item.marginPercent, salePrice: consolidatedPrice(item), costs: item.product.costs.map(link => link.costItem).filter(cost => cost.active),
    extras: item.extras.map(row => ({ sku: row.input.sku, quantity: row.quantity, currentCost: row.input.currentCost, lastPurchaseExpense: row.input.lastPurchaseExpense })),
    expenses: item.itemExpenses.map(row => row.value),
  })),
  general: quote.expenses.map(row => row.value),
});

type QuotePricing = RankedBrands & { energyRate: Prisma.Decimal };
/** The colors the plates of the quotes use, as brand choices see them. */
const slotColors = (quote: LoadedQuote) => ({
  colorRecipe: quote.slots.flatMap(slot => slot.inputs.flatMap(row => row.colorInput ? [{ colorInput: row.colorInput }] : [])),
});
/** The energy rate and the brands of every color the quotes use, loaded once for all of them. */
async function quotePricing(db: Prisma.TransactionClient, quotes: LoadedQuote[]): Promise<QuotePricing> {
  const products = quotes.flatMap(quote => [...quote.items.map(item => item.product), slotColors(quote)]);
  const [energyRate, brands] = await Promise.all([currentEnergyRate(db), rankedBrands(db, products)]);
  return { energyRate, ...brands };
}

/** The colors the plates consume and their brands. Only the amount and the balance need stock:view: the name and the block do not reveal them. */
function quoteColors(quote: LoadedQuote, seeStock: boolean, { colors, free }: QuotePricing) {
  const products = quote.items.map(item => item.product);
  const stored = new Map([...products.flatMap(product => product.colorRecipe), ...slotColors(quote).colorRecipe].map(row => [row.colorInput.id, row.colorInput] as const));
  return [...stored.values()].map(color => {
    const brand = quote.colorBrands.find(row => row.colorInputId === color.id)?.input;
    const needed = sumValues(quote.slots.flatMap(slot => slot.inputs.filter(row => row.colorInputId === color.id).map(row => withLoss(row.quantity, slot.lossPercent))));
    return {
      id: color.id, label: colorLabel(color),
      brand: brand ? {
        id: brand.id, sku: brand.sku, name: brand.name, brand: brand.brand?.name ?? null, symbol: symbolOf(brand),
        block: brandBlock(products, color, brand.id, colors.get(color.id) ?? []), ...(seeStock ? { needed, free: free.get(brand.id) ?? null } : {}),
      } : null,
    };
  }).sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
}

/** Fields are listed one by one, so a cost never leaves the API by accident. Margin, consumption and budget need stock:view. */
function presentQuote(quote: LoadedQuote, seeCosts: boolean, pricing: QuotePricing) {
  const sale = quoteSale(quote);
  const budget = seeCosts ? budgetOf(quote, pricing) : null;
  return {
    id: quote.id, number: quote.number, status: quote.status, actions: quoteActions(quote.status),
    customerId: quote.customerId, customerActive: quote.customer?.active ?? null,
    customerName: quote.customerName, customerContact: quote.customerContact, title: quote.title, description: quote.description,
    details: quote.details as Detail[], printPlates: quote.slots.length, estimatedMinutes: quote.estimatedMinutes, deliveryDays: quote.deliveryDays,
    validUntil: day(quote.validUntil), expired: day(quote.validUntil) < brazilToday(), notes: quote.notes, paymentTerms: quote.paymentTerms, cancelReason: quote.cancelReason,
    printer: { id: quote.printer.id, name: quote.printer.name }, user: quote.user,
    slots: quote.slots.map(slot => ({
      position: slot.position, printer: { id: slot.printer.id, name: slot.printer.name }, minutes: slot.minutes, lossPercent: slot.lossPercent,
      items: slot.items.map(item => ({ productId: item.productId, quantity: item.quantity })),
      // What a plate takes is as sensitive as the recipe, so it needs stock:view too.
      ...(seeCosts ? {
        inputs: slot.inputs.map(row => ({
          productId: row.productId, inputId: row.colorInputId ? null : row.inputId, colorInputId: row.colorInputId, quantity: row.quantity,
          label: row.colorInput ? colorLabel(row.colorInput) : row.input?.sku ?? '', symbol: row.input ? symbolOf(row.input) : null,
        })),
      } : {}),
    })),
    createdAt: quote.createdAt, sentAt: quote.sentAt, decidedAt: quote.decidedAt, productionOrder: quote.productionOrder, saleLink: quote.sale,
    discountPercent: quote.discountPercent, paymentMethodId: quote.paymentMethodId, paymentName: quote.paymentMethod?.name ?? null,
    feePercent: quoteFee(quote), customFee: quote.feePercent !== null,
    items: quote.items.map(item => ({
      productId: item.productId, sku: item.product.sku, name: item.product.name, symbol: symbolOf(item.product), imageFileId: item.product.imageFileId,
      // Only the names, which the customer may read. Brands never travel with the item.
      colors: [...new Set(item.product.colorRecipe.map(row => row.colorInput.color.name))].sort((a, b) => a.localeCompare(b, 'pt-BR')),
      quantity: item.quantity, fromStock: item.fromStock, salePrice: item.salePrice, stockPrice: item.stockPrice,
      // The customer sees one price per line: the total over the quantity.
      price: consolidatedPrice(item), total: lineTotal(item),
      extras: item.extras.map(row => ({ inputId: row.inputId, sku: row.input.sku, name: row.input.name, symbol: symbolOf(row.input), quantity: row.quantity })),
      expenses: item.itemExpenses.map(row => ({ title: row.title, value: row.value })),
      // What one piece takes is as sensitive as the balance, so the edited recipe needs stock:view too.
      ...(seeCosts ? {
        marginPercent: item.marginPercent,
        recipe: customRecipe(item) ? {
          inputs: item.recipeInputs.map(row => ({ inputId: row.inputId, sku: row.input.sku, name: row.input.name, symbol: symbolOf(row.input), quantity: suggestion(row.quantity) })),
          colors: item.recipeColors.map(row => ({ colorInputId: row.colorInputId, label: colorLabel(row.colorInput), quantity: suggestion(row.quantity) })),
        } : null,
      } : {}),
    })),
    colors: quoteColors(quote, seeCosts, pricing),
    expenses: quote.expenses.map(row => ({ title: row.title, value: row.value, charged: row.charged })),
    sale: sale && {
      gross: sale.gross, discount: sale.discount, charges: sale.charges, total: sale.total, fee: sale.fee, net: sale.net, ...(budget ? saleResult(sale, budget.totalCost) : {}),
    },
    budget,
  };
}

const plateConsumption = (quote: LoadedQuote) => quote.slots.flatMap(slot => slot.inputs.map(row => 'Placa ' + slot.position + ' · '
  + quote.items.find(item => item.productId === row.productId)?.product.sku + ' · ' + (row.colorInput ? colorLabel(row.colorInput) : row.input?.sku) + ' × ' + row.quantity.toFixed()));

/** Readable picture of a quote, so the audit shows what each change did. */
const quoteValues = (quote: LoadedQuote) => ({
  'Orçamento': quote.number, 'Situação': quoteStatusNames[quote.status], Cliente: quote.customerName, 'Cliente cadastrado': quote.customer?.name ?? null,
  Contato: quote.customerContact, 'Título': quote.title, 'Descrição': quote.description, Detalhes: (quote.details as Detail[]).map(row => row.label + ': ' + row.value),
  'Tempo (min)': quote.estimatedMinutes, 'Prazo (dias)': quote.deliveryDays, Validade: day(quote.validUntil),
  Placas: slotValues(quote.slots), 'Consumo das placas': plateConsumption(quote), 'Observação': quote.notes, 'Condições de pagamento': quote.paymentTerms,
  Produtos: quote.items.map(item => item.product.sku + ' × ' + item.quantity.toFixed() + ' · preço ' + item.salePrice.toFixed()
    + (item.fromStock.gt(0) ? ' (' + item.fromStock.toFixed() + ' do estoque' + (item.stockPrice ? ' a ' + item.stockPrice.toFixed() : '') + ')' : '')).sort(),
  'Fichas personalizadas': quote.items.filter(customRecipe).map(item => item.product.sku + ': ' + recipeText(item)),
  'Marcas por cor': quote.colorBrands.map(row => colorLabel(row.colorInput) + ': ' + row.input.sku).sort(),
  'Insumos extras': quote.items.flatMap(item => item.extras.map(row => item.product.sku + ' · ' + row.input.sku + ' × ' + row.quantity.toFixed() + ' ' + symbolOf(row.input))),
  'Despesas dos produtos': quote.items.flatMap(item => item.itemExpenses.map(row => item.product.sku + ' · ' + row.title + ': ' + row.value.toFixed())),
  Despesas: quote.expenses.map(row => row.title + ': ' + row.value.toFixed() + (row.charged ? ' (cobrada do cliente)' : '')).sort(),
  'Desconto (%)': quote.discountPercent.toFixed(), 'Forma de pagamento': quote.paymentMethod?.name ?? null, 'Taxa (%)': quote.feePercent?.toFixed() ?? null,
});

function quoteWhere({ status, from, to }: QuoteList, found: { text: string; number: number | null; productIds: string[] } | null): Prisma.QuoteWhereInput {
  const created = dayRange(from, to);
  return {
    ...(status ? { status: { in: status } } : {}), ...(created ? { createdAt: created } : {}),
    ...(found ? { OR: [
      { customerName: { contains: found.text, mode: 'insensitive' } }, { title: { contains: found.text, mode: 'insensitive' } },
      { items: { some: { productId: { in: found.productIds } } } },
      ...(found.number === null ? [] : [{ number: found.number }]),
    ] } : {}),
  };
}

const quoteOrder = (sort: QuoteList['sort']): Prisma.QuoteOrderByWithRelationInput[] => {
  if (!sort) return [{ number: 'desc' }];
  const key = { number: 'number', customer: 'customerName', status: 'status', validUntil: 'validUntil' }[sort.key];
  return [{ [key]: sort.direction }, { number: 'desc' }];
};

type QuotedProduct = RecipeProduct;
/** Whether a consumption names a line of the product's recipe: an exact input or a color. */
/** Each product's pieces on a plate, to scale what a kept plate consumed when its pieces change. */
const piecesOn = (items: { productId: string; quantity: Prisma.Decimal }[], productId: string) => items.find(item => item.productId === productId)?.quantity ?? zero;

@Injectable()
export class QuoteService {
  constructor(
    @Inject(Database) private db: Database, @Inject(ProductionOrderService) private orders: ProductionOrderService,
    @Inject(SaleService) private sales: SaleService, @Inject(CompanyService) private company: CompanyService, @Inject(FileService) private files: FileService,
  ) {}

  private async load(tx: Prisma.TransactionClient, id: string, action?: QuoteAction) {
    const quote = await tx.quote.findUnique({ where: { id }, include: quoteInclude });
    if (!quote) throw new NotFoundException('Orçamento não encontrado.');
    auditContext({ 'Orçamento': quote.number });
    const block = action && quoteBlock(quote.status, action);
    if (block) throw new ConflictException(block);
    return withRecipes(quote);
  }

  async overview(filters: QuoteList, seeCosts: boolean) {
    const { page, sort } = filters;
    const term = filters.search ? orderSearch(filters.search) : null;
    const where = quoteWhere(filters, term && { text: filters.search!, number: term.number, productIds: await matchingProductIds(this.db, term.pattern) });
    const [quotes, total, printers, paymentMethods, products, company, inputs, allColors] = await Promise.all([
      this.db.quote.findMany({ where, include: quoteInclude, orderBy: quoteOrder(sort), skip: (page - 1) * quotePageSize, take: quotePageSize }).then(rows => rows.map(withRecipes)),
      this.db.quote.count({ where }),
      this.db.printer.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      this.db.paymentMethod.findMany({ where: { active: true }, select: { id: true, name: true, feePercent: true }, orderBy: { name: 'asc' } }),
      // Only what an approval can turn into an order: active manufactured products with a recipe.
      this.db.product.findMany({
        where: { active: true, type: { isManufactured: true }, OR: [{ recipe: { some: {} } }, { colorRecipe: { some: {} } }] },
        select: {
          id: true, sku: true, name: true, salePrice: true, marginPercent: true, printMinutes: true, printerId: true, quantity: true, currentCost: true,
          ...colorChoiceSelect, ...productInclude, recipe: { select: { inputId: true, quantity: true } },
        },
        orderBy: { sku: 'asc' },
      }),
      this.db.companySettings.findUniqueOrThrow({ where: { id: 'default' }, select: { quoteValidityDays: true } }),
      // What can be an extra input or a line of an edited recipe: any active input. The panel leaves out the products of the quote itself.
      this.db.product.findMany({ where: { active: true, type: { isInput: true } }, select: { id: true, sku: true, name: true, ...productInclude }, orderBy: { sku: 'asc' } }),
      // Every color can enter an edited recipe, so each one comes with its brands.
      this.db.colorInput.findMany({ select: colorLabelSelect }),
    ]);
    const everyColor = { wastePercent: zero, recipe: [], colorRecipe: allColors.map(colorInput => ({ quantity: null, colorInput })) };
    const [pricing, colors, reserved] = await Promise.all([
      quotePricing(this.db, quotes), colorChoices(this.db, [...products, everyColor], seeCosts),
      seeCosts ? reservations(this.db, { productIds: products.map(product => product.id) }) : null,
    ]);
    return {
      colors,
      quotes: quotes.map(quote => presentQuote(quote, seeCosts, pricing)),
      page, pageSize: quotePageSize, total, printers, paymentMethods, quoteValidityDays: company.quoteValidityDays,
      inputs: inputs.map(input => ({ id: input.id, sku: input.sku, name: input.name, symbol: symbolOf(input) })),
      products: products.map(product => ({
        id: product.id, sku: product.sku, name: product.name, symbol: symbolOf(product), printMinutes: product.printMinutes, printerId: product.printerId,
        salePrice: product.salePrice, ...productColors(product, seeCosts),
        // The recipe suggests each plate's consumption, and what one piece takes is as sensitive as the balance.
        ...(seeCosts ? {
          marginPercent: product.marginPercent, currentCost: product.currentCost,
          // What a line may take from stock: the balance no open order or sale holds.
          free: Prisma.Decimal.max(0, product.quantity.minus(reserved!(product.id))),
          recipe: {
            inputs: product.recipe.map(row => ({ inputId: row.inputId, quantity: row.quantity })),
            colors: product.colorRecipe.map(row => ({ colorInputId: row.colorInput.id, quantity: row.quantity })),
          },
        } : {}),
      })),
    };
  }

  /**
   * What a plate consumes: what was typed, or, left out, what the same plate had on an edit, or what the recipe suggests.
   * A kept consumption follows the pieces: when a product's pieces on the plate change, it grows or shrinks in proportion.
   * A product new on the plate takes its recipe, and a kept color no longer in the recipe leaves.
   */
  private plateInputs<T extends { items: { productId: string; quantity: Prisma.Decimal }[]; inputs?: PlateInput[] }>(plates: T[], products: QuotedProduct[], current?: LoadedQuote) {
    return plates.map((plate, index) => {
      if (plate.inputs) return { ...plate, inputs: plate.inputs.map(row => ({ ...row, inputId: row.colorInputId ? null : row.inputId })) };
      const kept = current?.slots.find(slot => slot.position === index + 1);
      if (!kept) return { ...plate, inputs: recipeConsumption(plate.items, products) };
      const colors = (productId: string) => products.find(row => row.id === productId)?.colorRecipe.map(row => row.colorInput.id) ?? [];
      const inputs = plate.items.flatMap(item => {
        const before = piecesOn(kept.items, item.productId);
        const rows = kept.inputs.filter(row => row.productId === item.productId && (!row.colorInputId || colors(item.productId).includes(row.colorInputId)));
        if (!before.gt(0) || !rows.length) return recipeConsumption([item], products);
        return rows.map(row => ({
          productId: row.productId, inputId: row.colorInputId ? null : row.inputId, colorInputId: row.colorInputId,
          quantity: storedDecimal(row.quantity.times(item.quantity).div(before).toDecimalPlaces(12)),
        }));
      });
      return { ...plate, inputs };
    });
  }

  /** Every product must be one an approval can produce, and inactive printers, methods or customers only stay on a quote that already had them. */
  private async lines(tx: Prisma.TransactionClient, data: QuoteData, seeCosts: boolean, current?: LoadedQuote) {
    const ids = data.items.map(item => item.productId);
    if (new Set(ids).size !== ids.length) throw new ConflictException('Inclua cada produto apenas uma vez.');
    const printers = await tx.printer.findMany({ where: { id: { in: [...new Set(data.slots.map(slot => slot.printerId))] } } });
    for (const slot of data.slots) {
      const printer = printers.find(row => row.id === slot.printerId);
      if (!printer || (!printer.active && !current?.slots.some(row => row.printerId === printer.id))) throw new ConflictException('Escolha uma impressora ativa.');
    }
    const paymentMethodId = data.paymentMethodId === undefined ? current?.paymentMethodId ?? null : data.paymentMethodId;
    if (paymentMethodId) {
      const method = await tx.paymentMethod.findUnique({ where: { id: paymentMethodId } });
      if (!method) throw new NotFoundException('Forma de pagamento não encontrada.');
      if (!method.active && paymentMethodId !== current?.paymentMethodId) throw new ConflictException('Escolha uma forma de pagamento ativa.');
    }
    const customer = await resolveCustomer(tx, { customerId: data.customerId, customerName: data.customerName, customerContact: data.customerContact }, current?.customerId);
    if (!seeCosts && data.items.some(item => item.recipe !== undefined)) throw new ForbiddenException('Personalizar a ficha técnica exige acesso aos custos.');
    if (!seeCosts && data.slots.some(slot => slot.inputs !== undefined)) throw new ForbiddenException('Informar o consumo das placas exige acesso aos custos.');
    const recipes = await this.recipes(tx, data, current);
    const products: QuotedProduct[] = (await tx.product.findMany({ where: { id: { in: ids } }, include: recipeProductInclude }))
      .map(product => ({ ...product, ...recipes.get(product.id) }));
    const items = data.items.map(item => {
      const product = requireManufactured(products.find(row => row.id === item.productId));
      if (!current?.items.some(row => row.productId === product.id)) requireRecipe(product);
      const before = current?.items.find(row => row.productId === product.id);
      const recipe = recipes.get(product.id);
      const fromStock = storedDecimal(item.fromStock);
      if (fromStock.gt(item.quantity)) throw new BadRequestException('As peças do estoque de ' + product.sku + ' passam da quantidade.');
      return {
        productId: product.id, quantity: storedDecimal(item.quantity), fromStock, salePrice: storedDecimal(item.salePrice),
        stockPrice: fromStock.gt(0) && item.stockPrice ? storedDecimal(item.stockPrice) : null,
        recipeInputs: { create: recipe?.recipe.map(row => ({ inputId: row.inputId, quantity: storedDecimal(row.quantity ?? zero) })) ?? [] },
        recipeColors: { create: recipe?.colorRecipe.map(row => ({ colorInputId: row.colorInput.id, quantity: storedDecimal(row.quantity ?? zero) })) ?? [] },
        extras: { create: item.extras.map(row => ({ inputId: row.inputId, quantity: storedDecimal(row.quantity) })) },
        itemExpenses: { create: item.expenses.map(row => ({ title: row.title, value: storedDecimal(row.value) })) },
        // Without stock:view the margin cannot be seen, so it keeps what the quote or the product had.
        marginPercent: seeCosts && item.marginPercent !== undefined ? item.marginPercent : before ? before.marginPercent : product.marginPercent,
      };
    });
    // The approval may open a production order, so the quote must produce something. A sale only from stock is not a quote.
    if (items.every(item => item.fromStock.eq(item.quantity))) throw new BadRequestException('O orçamento precisa de ao menos uma peça a produzir.');
    // The plates print only what is produced.
    const plates = this.plateInputs(plateContents(data.slots, items.map(item => ({
      productId: item.productId, quantity: item.quantity.minus(item.fromStock), sku: products.find(product => product.id === item.productId)!.sku,
    }))), products, current);
    requirePlateInputs(plates);
    const exactIds = [...new Set(plates.flatMap(plate => plate.inputs.flatMap(row => !row.colorInputId && row.inputId ? [row.inputId] : [])))];
    const exact = exactIds.length ? await tx.product.findMany({ where: { id: { in: exactIds } }, include: { type: true } }) : [];
    requirePlateConsumption(plates, {
      inputs: new Map(exact.map(input => [input.id, { id: input.id, sku: input.sku, active: input.active, isInput: input.type.isInput }])),
      recipeColors: productId => products.find(product => product.id === productId)?.colorRecipe.map(row => row.colorInput.id) ?? [],
      productIds: ids, kept: current?.slots.flatMap(slot => slot.inputs.flatMap(row => row.inputId ? [row.inputId] : [])),
      skuOf: productId => products.find(product => product.id === productId)?.sku ?? productId,
    });
    // A brand is only chosen for a color some plate consumes.
    const used = { sku: '', recipe: [], colorRecipe: products.flatMap(product => product.colorRecipe).filter(row => plates.some(plate => plate.inputs.some(line => line.colorInputId === row.colorInput.id))) };
    const choosing = [...products.map(product => ({ ...product, colorRecipe: product.colorRecipe.filter(row => used.colorRecipe.includes(row)) }))];
    if (data.colorBrands?.length) requireBrands(choosing, data.colorBrands, (await rankedBrands(tx, choosing)).colors);
    const colorBrands = (data.colorBrands ?? current?.colorBrands ?? []).filter(row => used.colorRecipe.some(line => line.colorInput.id === row.colorInputId));
    await requireExtras(tx, data.items, ids, current?.items.flatMap(item => item.extras.map(row => row.inputId)));
    return {
      ...quoteSlotSummary(data.slots), paymentMethodId,
      customerId: customer.customerId, customerName: customer.customerName, customerContact: customer.customerContact,
      title: data.title, description: data.description, details: data.details, deliveryDays: data.deliveryDays, notes: data.notes, paymentTerms: data.paymentTerms,
      slots: { create: quoteSlotRows(plates) },
      discountPercent: data.discountPercent ?? current?.discountPercent ?? 0,
      feePercent: data.feePercent === undefined ? current?.feePercent ?? null : data.feePercent,
      items: { create: items },
      colorBrands: { create: colorBrands.map(({ colorInputId, inputId }) => ({ colorInputId, inputId })) },
      expenses: { create: data.manualExpenses.map(row => ({ title: row.title, value: storedDecimal(row.value), charged: row.charged })) },
    };
  }

  /**
   * The recipes edited for this quote. A product left out keeps what it had, so an edit by someone without stock:view never drops it.
   * New lines need active inputs, which are not the quote's own products, and a color appears once per product.
   */
  private async recipes(tx: Prisma.TransactionClient, data: QuoteData, current?: LoadedQuote) {
    const typed = data.items.flatMap(item => item.recipe ? [{ productId: item.productId, ...item.recipe }] : []);
    const [inputs, colors] = await Promise.all([
      tx.product.findMany({ where: { id: { in: typed.flatMap(row => row.inputs.map(line => line.inputId)) } }, include: { type: true, unit: true } }),
      tx.colorInput.findMany({ where: { id: { in: typed.flatMap(row => row.colors.map(line => line.colorInputId)) } }, select: colorLabelSelect }),
    ]);
    const recipes = new Map<string, ProductRecipe>();
    for (const item of data.items) {
      const kept = item.recipe === undefined ? current?.items.find(row => row.productId === item.productId) : undefined;
      if (kept && customRecipe(kept)) {
        recipes.set(item.productId, {
          recipe: kept.recipeInputs.map(row => ({ ...row, quantity: suggestion(row.quantity) })),
          colorRecipe: kept.recipeColors.map(row => ({ ...row, quantity: suggestion(row.quantity) })),
        });
        continue;
      }
      if (!item.recipe) continue;
      const { inputs: inputLines, colors: colorLines } = item.recipe;
      if (new Set(inputLines.map(row => row.inputId)).size !== inputLines.length) throw new BadRequestException('Inclua cada insumo apenas uma vez na ficha.');
      if (new Set(colorLines.map(row => row.colorInputId)).size !== colorLines.length) throw new BadRequestException('Inclua cada cor apenas uma vez na ficha.');
      recipes.set(item.productId, {
        recipe: inputLines.map(line => {
          const input = inputs.find(row => row.id === line.inputId);
          if (!input) throw new NotFoundException('Insumo não encontrado.');
          if (!input.active || !input.type.isInput) throw new ConflictException(input.sku + ' não é um insumo ativo.');
          if (data.items.some(row => row.productId === input.id)) throw new ConflictException(input.sku + ' é um produto deste orçamento.');
          return { productId: item.productId, inputId: input.id, quantity: line.quantity && suggestion(storedDecimal(line.quantity)), input };
        }),
        colorRecipe: colorLines.map(line => {
          const colorInput = colors.find(row => row.id === line.colorInputId);
          if (!colorInput) throw new NotFoundException('Cor não encontrada.');
          return { productId: item.productId, colorInputId: colorInput.id, quantity: line.quantity && suggestion(storedDecimal(line.quantity)), colorInput };
        }),
      });
    }
    return recipes;
  }

  create(data: QuoteData, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const values = await this.lines(tx, data, seeCosts);
      const { quoteValidityDays } = await tx.companySettings.findUniqueOrThrow({ where: { id: 'default' } });
      const validUntil = new Date(data.validUntil ?? addDays(brazilToday(), quoteValidityDays));
      const quote = withRecipes(await tx.quote.create({ data: { ...values, validUntil, userId }, include: quoteInclude }));
      auditChange(null, quoteValues(quote));
      return presentQuote(quote, seeCosts, await quotePricing(tx, [quote]));
    });
  }

  /** Items, plates, expenses and brands are rebuilt from the form, as nothing has moved yet. */
  update(id: string, data: QuoteData, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const before = await this.load(tx, id, 'edit');
      const values = await this.lines(tx, data, seeCosts, before);
      await tx.quoteSlot.deleteMany({ where: { quoteId: id } });
      await tx.quoteItem.deleteMany({ where: { quoteId: id } });
      await tx.quoteExpense.deleteMany({ where: { quoteId: id } });
      await tx.quoteColorBrand.deleteMany({ where: { quoteId: id } });
      const quote = withRecipes(await tx.quote.update({
        where: { id }, data: { ...values, ...(data.validUntil ? { validUntil: new Date(data.validUntil) } : {}) }, include: quoteInclude,
      }));
      auditChange(quoteValues(before), quoteValues(quote));
      return presentQuote(quote, seeCosts, await quotePricing(tx, [quote]));
    });
  }

  private decide(id: string, action: 'send' | 'reject' | 'cancel', seeCosts: boolean, reason?: string) {
    return serial(this.db, async tx => {
      const before = await this.load(tx, id, action);
      const now = new Date();
      const data: Prisma.QuoteUpdateInput = action === 'send' ? { status: 'SENT', sentAt: now }
        : action === 'reject' ? { status: 'REJECTED', decidedAt: now } : { status: 'CANCELED', decidedAt: now, cancelReason: reason };
      const quote = withRecipes(await tx.quote.update({ where: { id }, data, include: quoteInclude }));
      auditChange({ 'Situação': quoteStatusNames[before.status] }, { 'Situação': quoteStatusNames[quote.status], ...(reason ? { Motivo: reason } : {}) });
      return presentQuote(quote, seeCosts, await quotePricing(tx, [quote]));
    });
  }

  send(id: string, seeCosts: boolean) { return this.decide(id, 'send', seeCosts); }
  reject(id: string, seeCosts: boolean) { return this.decide(id, 'reject', seeCosts); }
  cancel(id: string, reason: string, seeCosts: boolean) { return this.decide(id, 'cancel', seeCosts, reason); }

  /**
   * The planned order takes the quote's plates (pending, to be scheduled in the order), consumption, brands, extras, consolidated
   * prices, margins, discount, payment, customer and expenses: the general ones and each product's own, tied to the product.
   */
  private orderFrom(tx: Prisma.TransactionClient, quote: LoadedQuote, userId: string) {
    const colorIds = new Set(quote.slots.flatMap(slot => slot.inputs.flatMap(row => row.colorInputId ? [row.colorInputId] : [])));
    return this.orders.createIn(tx, {
      slots: quote.slots.map(slot => ({
        printerId: slot.printerId, minutes: slot.minutes, lossPercent: slot.lossPercent, plannedStart: null,
        items: slot.items.map(({ productId, quantity }) => ({ productId, quantity })),
        inputs: slot.inputs.map(row => ({ productId: row.productId, inputId: row.colorInputId ? null : row.inputId, colorInputId: row.colorInputId, quantity: row.quantity })),
      })),
      notes: ('Orçamento #' + quote.number + ' · ' + quote.customerName).slice(0, 500),
      customerId: quote.customerId, customerName: quote.customerName, customerContact: quote.customerContact,
      discountPercent: quote.discountPercent, paymentMethodId: quote.paymentMethodId, feePercent: quote.feePercent,
      items: quote.items.map(item => ({
        productId: item.productId, quantity: item.quantity.minus(item.fromStock), fromStock: item.fromStock, salePrice: consolidatedPrice(item),
        marginPercent: item.marginPercent, extras: item.extras.map(({ inputId, quantity }) => ({ inputId, quantity })),
      })),
      manualExpenses: [
        ...quote.expenses.map(row => ({ title: row.title, value: row.value, charged: row.charged, productId: null })),
        ...quote.items.flatMap(item => item.itemExpenses.map(row => ({ title: row.title, value: row.value, charged: false, productId: item.productId }))),
      ],
      colorBrands: quote.colorBrands.filter(row => colorIds.has(row.colorInputId)).map(({ colorInputId, inputId }) => ({ colorInputId, inputId })),
    }, userId, true, quote.customerId);
  }

  /**
   * The draft sale takes the customer (the register fills what the quote does not have), the pieces at the consolidated price,
   * the conditions and the charged expenses. The installments are set in the sale.
   */
  private saleFrom(tx: Prisma.TransactionClient, quote: LoadedQuote, userId: string, orderId: string | null) {
    return this.sales.createIn(tx, {
      customerId: quote.customerId, customerName: quote.customerName, ...(quote.customerContact ? { customerContact: quote.customerContact } : {}),
      notes: ('Orçamento #' + quote.number + ' · ' + quote.title).slice(0, 500), paymentTerms: quote.paymentTerms,
      discountPercent: quote.discountPercent, paymentMethodId: quote.paymentMethodId, feePercent: quote.feePercent,
      charges: quote.expenses.filter(row => row.charged && row.value.gt(0)).map(row => ({ title: row.title, value: row.value })),
      items: quote.items.map(item => ({ productId: item.productId, quantity: item.quantity, salePrice: consolidatedPrice(item) })), kits: [],
    }, userId, orderId, quote.customerId);
  }

  /** The quote, the order and the sale are saved in one transaction, so a missing piece leaves the quote as it was. */
  approve(id: string, { mode }: z.infer<typeof approveFields>, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const before = await this.load(tx, id, 'approve');
      const order = mode === 'SALE' ? null : await this.orderFrom(tx, before, userId);
      const sale = mode === 'ORDER' ? null : await this.saleFrom(tx, before, userId, order?.id ?? null);
      const quote = withRecipes(await tx.quote.update({
        where: { id }, data: { status: 'APPROVED', decidedAt: new Date(), productionOrderId: order?.id ?? null, saleId: sale?.id ?? null }, include: quoteInclude,
      }));
      // The order describes itself in the same event; the quote's own keys come last so they win.
      auditChange({ 'Situação': quoteStatusNames[before.status] }, {
        'Situação': quoteStatusNames.APPROVED, ...(order ? { 'Ordem de produção': order.number } : {}), ...(sale ? { Venda: '#' + sale.number } : {}),
      });
      return presentQuote(quote, seeCosts, await quotePricing(tx, [quote]));
    });
  }

  /**
   * What a new order takes from these quotes: a draft the person still adjusts before creating it. Only quotes that
   * could be approved enter, since creating the order approves them.
   */
  async importDraft(ids: string[], seeCosts: boolean) {
    const quotes = (await this.db.quote.findMany({ where: { id: { in: ids } }, include: quoteInclude })).map(withRecipes);
    if (quotes.length !== ids.length) throw new NotFoundException('Orçamento não encontrado.');
    const ordered = ids.map(id => quotes.find(quote => quote.id === id)!);
    for (const quote of ordered) {
      if (quoteBlock(quote.status, 'approve')) throw new ConflictException('O orçamento #' + quote.number + ' já foi aprovado, recusado ou cancelado.');
    }
    const draft = mergeQuotes(ordered.map((quote): ImportedQuote => ({
      id: quote.id, number: quote.number, customerId: quote.customerId, customerName: quote.customerName, customerContact: quote.customerContact,
      discountPercent: quote.discountPercent, paymentMethodId: quote.paymentMethodId, feePercent: quote.feePercent,
      items: quote.items.map(item => ({
        productId: item.productId, sku: item.product.sku, quantity: item.quantity, fromStock: item.fromStock, salePrice: item.salePrice, stockPrice: item.stockPrice,
        marginPercent: seeCosts ? item.marginPercent : null,
        extras: item.extras.map(({ inputId, quantity }) => ({ inputId, quantity })), expenses: item.itemExpenses.map(({ title, value }) => ({ title, value })),
      })),
      slots: quote.slots.map(slot => ({
        printerId: slot.printerId, minutes: slot.minutes, lossPercent: slot.lossPercent, items: slot.items.map(({ productId, quantity }) => ({ productId, quantity })),
        inputs: slot.inputs.map(row => ({ productId: row.productId, inputId: row.colorInputId ? null : row.inputId, colorInputId: row.colorInputId, quantity: row.quantity })),
      })),
      expenses: quote.expenses.map(({ title, value, charged }) => ({ title, value, charged })),
      colorBrands: quote.colorBrands.filter(row => quote.slots.some(slot => slot.inputs.some(line => line.colorInputId === row.colorInputId))).map(row => ({
        colorInputId: row.colorInputId, inputId: row.inputId, sku: row.input.sku, color: colorLabel(row.colorInput),
      })),
    })));
    return seeCosts ? draft : { ...draft, items: draft.items.map(({ marginPercent: _, ...item }) => item) };
  }

  remove(id: string) {
    return serial(this.db, async tx => {
      const quote = await this.load(tx, id, 'delete');
      await tx.quote.delete({ where: { id } });
      auditChange(quoteValues(quote), null);
      return { id };
    });
  }

  schedule(query: z.infer<typeof scheduleQuery>) { return this.orders.schedule(query); }

  /** The letterhead for the customer's PDF. Reading it needs quotes:view, not access to the company settings. */
  letterhead() { return this.company.get(); }
  logo() { return this.company.openLogo(); }

  /** Only the image of a product that is in some quote, so this route never becomes a way into the whole catalog. */
  async productImage(productId: string) {
    if (!await this.db.quoteItem.count({ where: { productId } })) throw new NotFoundException('Imagem não encontrada.');
    return this.files.openProductImage(productId);
  }
}

const seesCosts = (request: Authenticated) => canAccess(request.identity.permissions, 'stock:view');

@Controller('quotes')
export class QuoteController {
  constructor(@Inject(QuoteService) private quotes: QuoteService) {}

  @Require('quotes:view')
  @Get()
  overview(@Req() request: Authenticated, @Query() query: unknown) { return this.quotes.overview(parse(listFields, query), seesCosts(request)); }

  /** The plates already scheduled in production orders, as numbers and times only, for who quotes a deadline without seeing the production. */
  @Require('quotes:view')
  @Get('schedule')
  schedule(@Query() query: unknown) { return this.quotes.schedule(parse(scheduleQuery, query)); }

  @Require('quotes:view')
  @Get('letterhead')
  letterhead() { return this.quotes.letterhead(); }

  @Require('quotes:view')
  @Get('letterhead/logo')
  @Header('X-Content-Type-Options', 'nosniff')
  async logo() { return inlineImage(await this.quotes.logo()); }

  @Require('quotes:view')
  @Get('products/:id/image')
  @Header('X-Content-Type-Options', 'nosniff')
  async productImage(@Param('id') id: string) { return inlineImage(await this.quotes.productImage(parse(idField, id))); }

  @Require('quotes:operate')
  @Audit('Criar orçamento')
  @Post()
  create(@Req() request: Authenticated, @Body() body: unknown) { return this.quotes.create(parse(quoteFields, body), request.identity.id, seesCosts(request)); }

  @Require('quotes:operate')
  @Audit('Editar orçamento')
  @Patch(':id')
  update(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.quotes.update(parse(idField, id), parse(quoteFields, body), seesCosts(request));
  }

  @Require('quotes:operate')
  @Audit('Enviar orçamento')
  @Post(':id/send')
  @HttpCode(200)
  send(@Req() request: Authenticated, @Param('id') id: string) { return this.quotes.send(parse(idField, id), seesCosts(request)); }

  @Require('quotes:operate')
  @Audit('Recusar orçamento')
  @Post(':id/reject')
  @HttpCode(200)
  reject(@Req() request: Authenticated, @Param('id') id: string) { return this.quotes.reject(parse(idField, id), seesCosts(request)); }

  @Require('quotes:operate')
  @Audit('Cancelar orçamento')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.quotes.cancel(parse(idField, id), parse(cancelFields, body).reason, seesCosts(request));
  }

  /** Approving opens an order, a sale or both, and each one needs the permission to operate its module. */
  @Require('quotes:operate')
  @Audit('Aprovar orçamento')
  @Post(':id/approve')
  @HttpCode(200)
  approve(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    const data = parse(approveFields, body ?? {});
    const { permissions } = request.identity;
    if (data.mode !== 'SALE' && !canAccess(permissions, 'production:operate')) throw new ForbiddenException('Seu perfil não cria ordens de produção.');
    if (data.mode !== 'ORDER' && !canAccess(permissions, 'sales:operate')) throw new ForbiddenException('Seu perfil não cria vendas.');
    return this.quotes.approve(parse(idField, id), data, request.identity.id, seesCosts(request));
  }

  /** Creating the order approves the quotes, so the draft needs the same permissions as an approval. */
  @Require('quotes:operate', 'production:operate')
  @Get('import')
  importDraft(@Req() request: Authenticated, @Query() query: unknown) { return this.quotes.importDraft(parse(importQuery, query), seesCosts(request)); }

  @Require('quotes:operate')
  @Audit('Excluir orçamento')
  @Delete(':id')
  remove(@Param('id') id: string) { return this.quotes.remove(parse(idField, id)); }
}
