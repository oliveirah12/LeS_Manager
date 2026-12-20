import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Inject, Injectable, NotFoundException, Param, Patch, Post, Query, Req, StreamableFile,
} from '@nestjs/common';
import { Prisma, QuoteStatus } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { canAccess } from '../access/security';
import { Audit, auditChange, auditContext } from '../audit/recorder';
import { marginField, productInclude } from '../catalog/catalog';
import { colorLabel, colorLabelSelect, colorLine, memberSelect } from '../catalog/colors';
import { currentEnergyRate, pricingSelect } from '../catalog/pricing';
import { FileService } from '../files/files';
import { imageType } from '../files/rules';
import {
  brandBlock, brandsInUse, colorBrandsField, colorChoices, colorChoiceSelect, productColors, RankedBrands, rankedBrands, requireBrands,
} from '../production/brands';
import { InputUse, suggestedExpense } from '../production/expenses';
import { allocateExtras, allocationNames, extraInputsField, requireExtras } from '../production/extras';
import { matchingProductIds, orderSearch } from '../production/order-search';
import { plateContents, quoteSlotRows, quoteSlotsField, quoteSlotsOf, quoteSlotSummary, slotsMachineCost, slotValues } from '../production/slots';
import { manualExpenses, minutesField, ProductionOrderService, RecipeProduct, recipeProductInclude, requireManufactured, requireRecipe, scheduleQuery } from '../production/orders';
import { SaleService } from '../sales/sales';
import { orderSale, saleFields, saleResult } from '../production/sale';
import { CompanyService, optionalText } from '../registrations/company';
import { Database, dayRange, idField, listFilter, nameField, nonnegative, parse, positive, serial, sortField, storedDecimal, symbolOf } from '../shared';
import { mixedLineCost, pricingBreakdown, printerHourCost, productionBudget, sumValues } from '../stock/cost';
import { mergeQuotes, sharedRecipes } from './import';
import { reservations } from '../stock/reservations';
import { addDays, quoteActions, QuoteAction, quoteBlock, quoteStatusNames } from './rules';

const detailField = z.object({
  label: z.string().trim().min(1, 'Informe o nome do detalhe').max(60, 'Use até 60 caracteres no nome do detalhe'),
  value: z.string().trim().min(1, 'Informe o valor do detalhe').max(300, 'Use até 300 caracteres no detalhe'),
});
const startField = z.iso.datetime().transform(value => new Date(value));
const wholeField = (max: number, message: string) => z.number().int(message).min(1, message).max(max, message).nullable().default(null);
export const quoteFields = z.object({
  customerName: nameField,
  customerContact: optionalText(160),
  title: z.string().trim().min(1, 'Informe o título do orçamento').max(160),
  description: optionalText(2000),
  details: z.array(detailField).max(20).default([]),
  /** One printer and time, or `slots` when the quote plans several plates. */
  estimatedMinutes: minutesField.optional(),
  slots: quoteSlotsField,
  deliveryDays: wholeField(365, 'Informe o prazo em dias inteiros, de 1 a 365'),
  /** A forecast that never books the printer, so it may touch a busy time. Left out on an edit, it stays, and null clears it. */
  plannedStart: startField.nullable().optional(),
  /** Left out on creation, the validity follows the company settings. */
  validUntil: z.iso.date().optional(),
  printerId: idField.optional(),
  notes: optionalText(500),
  ...saleFields,
  items: z.array(z.object({
    productId: idField, quantity: positive, salePrice: positive, marginPercent: marginField.nullable().optional(),
    /** Of `quantity`, the pieces that come from stock. The rest is produced. */
    fromStock: nonnegative.default(new Prisma.Decimal(0)),
    /** A recipe for this quote only, per piece and before waste. Left out on an edit it stays as it was, and null returns to the registered one. */
    recipe: z.object({
      inputs: z.array(z.object({ inputId: idField, quantity: positive })).max(100).default([]),
      colors: z.array(z.object({ colorInputId: idField, quantity: positive })).max(50).default([]),
    }).refine(recipe => recipe.inputs.length + recipe.colors.length > 0, 'A ficha personalizada precisa de pelo menos um insumo ou uma cor.').nullable().optional(),
  })).min(1).max(50),
  manualExpenses: manualExpenses.default([]),
  /** Left out on an edit, the quote keeps its brands. */
  colorBrands: colorBrandsField.optional(),
  /** Inputs outside the recipes, hidden from the customer. */
  extraInputs: extraInputsField,
});
type QuoteData = z.infer<typeof quoteFields>;
/** One start per plate, in order. `plannedStart` alone serves a quote with a single plate. */
const approveFields = z.object({
  /** SALE sells what stock already has, ORDER_SALE makes the pieces for a linked sale, and ORDER only makes them. */
  mode: z.enum(['SALE', 'ORDER_SALE', 'ORDER']).default('ORDER'),
  plannedStart: startField.optional(), starts: z.array(startField).min(1).max(20).optional(),
});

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

/** What prices a product of the quote: its recipe with the input costs, the linked costs and the image. */
const quotedProduct = {
  select: {
    id: true, sku: true, name: true, active: true, imageFileId: true, salePrice: true, marginPercent: true, wastePercent: true, printMinutes: true, currentCost: true,
    type: { select: { isManufactured: true } }, unit: productInclude.unit, costs: pricingSelect.costs,
    recipe: { select: { inputId: true, quantity: true, input: { select: { sku: true, currentCost: true, lastPurchaseExpense: true, unit: { select: { familyId: true } } } } } },
    colorRecipe: { select: { quantity: true, colorInput: { select: colorLabelSelect } } },
  },
} as const;
const quoteInclude = {
  printer: true, paymentMethod: true, user: { select: { name: true } }, productionOrder: { select: { id: true, number: true } }, sale: { select: { id: true, number: true } },
  expenses: { orderBy: { title: 'asc' } },
  items: {
    orderBy: { productId: 'asc' },
    include: {
      product: quotedProduct,
      recipeInputs: { orderBy: { inputId: 'asc' }, include: { input: { include: productInclude } } },
      recipeColors: { orderBy: { colorInputId: 'asc' }, include: { colorInput: { select: colorLabelSelect } } },
    },
  },
  colorBrands: { orderBy: { colorInputId: 'asc' }, include: { input: { select: memberSelect } } },
  slots: { orderBy: { position: 'asc' }, include: { printer: true, items: { orderBy: { productId: 'asc' }, include: { product: { select: { sku: true } } } } } },
  inputs: {
    orderBy: { inputId: 'asc' },
    include: { input: { select: { sku: true, name: true, currentCost: true, lastPurchaseExpense: true, unit: productInclude.unit } } },
  },
} as const;
type LoadedQuote = Prisma.QuoteGetPayload<{ include: typeof quoteInclude }>;
type Detail = z.infer<typeof detailField>;
type QuoteItemRow = LoadedQuote['items'][number];
type ProductRecipe = Pick<RecipeProduct, 'recipe' | 'colorRecipe'>;

const customRecipe = (item: Pick<QuoteItemRow, 'recipeInputs' | 'recipeColors'>) => item.recipeInputs.length + item.recipeColors.length > 0;
/**
 * The quote with each product priced by the recipe it will produce: the one edited for the quote, frozen as it was saved,
 * or the registered one, which still follows the catalog until the approval. Everything after the load reads only this.
 */
const withRecipes = (quote: LoadedQuote): LoadedQuote => ({
  ...quote,
  items: quote.items.map(item => customRecipe(item) ? { ...item, product: { ...item.product, recipe: item.recipeInputs, colorRecipe: item.recipeColors } } : item),
});
/** The edited recipes of a quote, as the order reads a product's recipe. */
const editedRecipes = (quote: LoadedQuote) => new Map<string, ProductRecipe>(quote.items.filter(customRecipe)
  .map(item => [item.productId, { recipe: item.recipeInputs, colorRecipe: item.recipeColors }]));
const recipeText = (item: QuoteItemRow) => [
  ...item.recipeInputs.map(row => row.input.sku + ' × ' + row.quantity.toFixed()), ...item.recipeColors.map(row => colorLabel(row.colorInput) + ' × ' + row.quantity.toFixed()),
].join(', ');

const day = (value: Date) => value.toISOString().slice(0, 10);
const brazilToday = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const quoteFee = (quote: LoadedQuote) => quote.feePercent ?? quote.paymentMethod?.feePercent ?? new Prisma.Decimal(0);

/** The pieces of an item that are produced. The ones from stock consume nothing. */
const produced = (item: LoadedQuote['items'][number]) => item.quantity.minus(item.fromStock);
/** What an item consumes of one recipe line, waste included. */
const planned = (item: LoadedQuote['items'][number], quantity: Prisma.Decimal) =>
  quantity.times(produced(item)).times(item.product.wastePercent.div(100).plus(1)).toDecimalPlaces(12);

/**
 * Live cost of a quote, as the order it would become: recipes with waste at the current average, the printer's hour for the
 * estimated time, the purchase expenses of the inputs and the manual ones. Each product then gets its linked costs and margin.
 */
function quoteBudget(quote: LoadedQuote, { energyRate, colors }: QuotePricing) {
  const rows = quote.items.flatMap(item => [
    ...item.product.recipe.map(row => ({
      productId: item.productId, inputId: row.inputId, familyId: row.input.unit.familyId, unitCost: row.input.currentCost, sku: row.input.sku, unitExpense: row.input.lastPurchaseExpense,
      planned: planned(item, row.quantity),
    })),
    // A color costs what its chosen brand costs. Without a choice it is one input at the average of its brands.
    ...item.product.colorRecipe.map(row => {
      const brand = quote.colorBrands.find(choice => choice.colorInputId === row.colorInput.id)?.input;
      if (brand) return {
        productId: item.productId, inputId: brand.id, familyId: brand.unit.familyId, unitCost: brand.currentCost, sku: brand.sku, unitExpense: brand.lastPurchaseExpense,
        planned: planned(item, row.quantity),
      };
      const { unitCost, unitExpense } = colorLine(colors.get(row.colorInput.id) ?? []);
      return {
        productId: item.productId, inputId: row.colorInput.id, familyId: row.colorInput.familyId, unitCost, sku: colorLabel(row.colorInput), unitExpense,
        planned: planned(item, row.quantity),
      };
    }),
  ]);
  // Extras shared among the products enter each piece's cost. TOTAL ones are added to the quote only, below.
  const extraRow = (row: LoadedQuote['inputs'][number], productId: string, planned: Prisma.Decimal) => ({
    productId, inputId: row.inputId, familyId: row.input.unit.familyId, unitCost: row.input.currentCost, sku: row.input.sku, unitExpense: row.input.lastPurchaseExpense, planned,
  });
  const shared = quote.inputs.filter(row => row.allocation !== 'TOTAL');
  // Extras go with the produced pieces, as the order consumes them. The ones from stock are already finished.
  for (const part of allocateExtras(quote.items.map(item => ({ productId: item.productId, planned: produced(item), salePrice: item.salePrice })), shared)) {
    rows.push(extraRow(shared.find(row => row.inputId === part.inputId)!, part.productId, part.planned));
  }
  const uses = new Map<string, InputUse>();
  for (const row of rows) uses.set(row.inputId, { unitExpense: row.unitExpense, quantity: (uses.get(row.inputId)?.quantity ?? new Prisma.Decimal(0)).plus(row.planned) });
  const budget = productionBudget({
    items: quote.items.map(item => ({ productId: item.productId, planned: produced(item) })), rows, minutes: quote.estimatedMinutes,
    hourCost: printerHourCost(quote.printer.powerWatts, energyRate, quote.printer.hourlyCost), machineCost: slotsMachineCost(quote.slots, energyRate),
    expenses: [
      ...[...uses].map(([inputId, use]) => ({ inputId, value: suggestedExpense(use) })),
      ...quote.expenses.map(row => ({ inputId: null, value: row.value })),
    ],
  });
  const total = quote.inputs.filter(row => row.allocation === 'TOTAL');
  const extraCost = sumValues(total.flatMap(row => row.input.currentCost ? [row.input.currentCost.times(row.quantity).toDecimalPlaces(12)] : []));
  const extraExpense = sumValues(total.map(row => suggestedExpense({ unitExpense: row.input.lastPurchaseExpense, quantity: row.quantity })));
  // Pieces from stock without an average cost leave the line partial, as an input without cost does.
  const unknownStock = quote.items.filter(item => item.fromStock.gt(0) && item.product.currentCost === null);
  const missing = [...rows, ...total.map(row => extraRow(row, '', row.quantity))].filter(row => row.unitCost === null).map(row => row.sku);
  const lines = budget.items.map(row => {
    const item = quote.items.find(line => line.productId === row.productId)!;
    return { row, item, mixed: mixedLineCost({ quantity: item.quantity, fromStock: item.fromStock, producedCost: row.totalCost, stockUnitCost: item.product.currentCost }) };
  });
  const stockCost = sumValues(lines.map(line => line.mixed.stockCost));
  return {
    ...budget, stockCost,
    materialCost: budget.materialCost.plus(extraCost), expenseCost: budget.expenseCost.plus(extraExpense),
    totalCost: budget.totalCost.plus(extraCost).plus(extraExpense).plus(stockCost),
    partialCost: budget.partialCost || total.some(row => row.input.currentCost === null) || unknownStock.length > 0,
    missingCost: [...new Set([...missing, ...unknownStock.map(item => item.product.sku)])].sort(),
    items: lines.map(({ row, item, mixed }) => {
      const costs = item.product.costs.map(link => link.costItem).filter(cost => cost.active);
      const pricing = pricingBreakdown(mixed.unitCost, costs, item.marginPercent, item.salePrice);
      return {
        ...row, totalCost: mixed.totalCost, unitCost: mixed.unitCost,
        // The two parts, so the panel can explain the average.
        produced: produced(item), producedUnitCost: row.unitCost, fromStock: item.fromStock,
        stockUnitCost: item.fromStock.gt(0) ? item.product.currentCost : null, stockCost: mixed.stockCost,
        pricedCost: pricing.totalCost, salePercent: pricing.salePercent, suggestedPrice: pricing.suggestedPrice, realMargin: pricing.realMargin, belowTargetMargin: pricing.belowTargetMargin,
      };
    }),
  };
}

type QuotePricing = RankedBrands & { energyRate: Prisma.Decimal };
/** The energy rate and the brands of every color the quotes use, loaded once for all of them. */
async function quotePricing(db: Prisma.TransactionClient, quotes: LoadedQuote[]): Promise<QuotePricing> {
  const [energyRate, brands] = await Promise.all([currentEnergyRate(db), rankedBrands(db, quotes.flatMap(quote => quote.items.map(item => item.product)))]);
  return { energyRate, ...brands };
}

/** The colors of the quote's recipes and their brands. Only the balance needs stock:view: the name and the block do not reveal it. */
function quoteColors(quote: LoadedQuote, seeStock: boolean, { colors, free }: QuotePricing) {
  const products = quote.items.map(item => item.product);
  const stored = new Map(products.flatMap(product => product.colorRecipe.map(row => [row.colorInput.id, row.colorInput] as const)));
  return [...stored.values()].map(color => {
    const brand = quote.colorBrands.find(row => row.colorInputId === color.id)?.input;
    const needed = sumValues(quote.items.flatMap(item => item.product.colorRecipe.filter(row => row.colorInput.id === color.id).map(row => planned(item, row.quantity))));
    return {
      id: color.id, label: colorLabel(color),
      brand: brand ? {
        id: brand.id, sku: brand.sku, name: brand.name, brand: brand.brand?.name ?? null, symbol: symbolOf(brand),
        block: brandBlock(products, color, brand.id, colors.get(color.id) ?? []), ...(seeStock ? { needed, free: free.get(brand.id) ?? null } : {}),
      } : null,
    };
  }).sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
}

/** Fields are listed one by one, so a cost never leaves the API by accident. Margin and budget need stock:view. */
function presentQuote(quote: LoadedQuote, seeCosts: boolean, pricing: QuotePricing) {
  const sale = orderSale(quote.items.map(item => ({ quantity: item.quantity, salePrice: item.salePrice })), quote.discountPercent, quoteFee(quote));
  const budget = seeCosts ? quoteBudget(quote, pricing) : null;
  return {
    id: quote.id, number: quote.number, status: quote.status, actions: quoteActions(quote.status),
    customerName: quote.customerName, customerContact: quote.customerContact, title: quote.title, description: quote.description,
    details: quote.details as Detail[], printPlates: quote.slots.length, estimatedMinutes: quote.estimatedMinutes, deliveryDays: quote.deliveryDays, plannedStart: quote.plannedStart,
    validUntil: day(quote.validUntil), expired: day(quote.validUntil) < brazilToday(), notes: quote.notes,
    printer: { id: quote.printer.id, name: quote.printer.name }, user: quote.user,
    slots: quote.slots.map(slot => ({
      position: slot.position, printer: { id: slot.printer.id, name: slot.printer.name }, plannedStart: slot.plannedStart, minutes: slot.minutes,
      items: slot.items.map(item => ({ productId: item.productId, quantity: item.quantity })),
    })),
    createdAt: quote.createdAt, sentAt: quote.sentAt, decidedAt: quote.decidedAt, productionOrder: quote.productionOrder, saleLink: quote.sale,
    discountPercent: quote.discountPercent, paymentMethodId: quote.paymentMethodId, paymentName: quote.paymentMethod?.name ?? null,
    feePercent: quoteFee(quote), customFee: quote.feePercent !== null,
    items: quote.items.map(item => ({
      productId: item.productId, sku: item.product.sku, name: item.product.name, symbol: symbolOf(item.product), imageFileId: item.product.imageFileId,
      // Only the names, which the customer may read. Brands never travel with the item.
      colors: [...new Set(item.product.colorRecipe.map(row => row.colorInput.color.name))].sort((a, b) => a.localeCompare(b, 'pt-BR')),
      quantity: item.quantity, fromStock: item.fromStock, salePrice: item.salePrice, total: item.quantity.times(item.salePrice).toDecimalPlaces(12),
      // What one piece takes is as sensitive as the balance, so the edited recipe needs stock:view too.
      ...(seeCosts ? {
        marginPercent: item.marginPercent,
        recipe: customRecipe(item) ? {
          inputs: item.recipeInputs.map(row => ({ inputId: row.inputId, sku: row.input.sku, name: row.input.name, symbol: symbolOf(row.input), quantity: row.quantity })),
          colors: item.recipeColors.map(row => ({ colorInputId: row.colorInputId, label: colorLabel(row.colorInput), quantity: row.quantity })),
        } : null,
      } : {}),
    })),
    colors: quoteColors(quote, seeCosts, pricing),
    expenses: quote.expenses.map(row => ({ title: row.title, value: row.value })),
    extraInputs: quote.inputs.map(row => ({
      inputId: row.inputId, sku: row.input.sku, name: row.input.name, symbol: symbolOf(row.input), quantity: row.quantity, allocation: row.allocation,
    })),
    sale: sale && { gross: sale.gross, discount: sale.discount, total: sale.total, fee: sale.fee, net: sale.net, ...(budget ? saleResult(sale, budget.totalCost) : {}) },
    budget,
  };
}

/** Readable picture of a quote, so the audit shows what each change did. */
const quoteValues = (quote: LoadedQuote) => ({
  'Orçamento': quote.number, 'Situação': quoteStatusNames[quote.status], Cliente: quote.customerName, Contato: quote.customerContact,
  'Título': quote.title, 'Descrição': quote.description, Detalhes: (quote.details as Detail[]).map(row => row.label + ': ' + row.value),
  'Tempo (min)': quote.estimatedMinutes, 'Prazo (dias)': quote.deliveryDays,
  'Início previsto': quote.plannedStart?.toISOString() ?? null, Validade: day(quote.validUntil),
  Impressora: quote.printer.name, Placas: slotValues(quote.slots), 'Observação': quote.notes,
  Produtos: quote.items.map(item => item.product.sku + ' × ' + item.quantity.toFixed() + (item.fromStock.gt(0) ? ' (' + item.fromStock.toFixed() + ' do estoque)' : '')
    + ' · preço ' + item.salePrice.toFixed()).sort(),
  'Fichas personalizadas': quote.items.filter(customRecipe).map(item => item.product.sku + ': ' + recipeText(item)),
  'Marcas por cor': quote.items.flatMap(item => item.product.colorRecipe.map(row => row.colorInput))
    .flatMap(color => quote.colorBrands.filter(row => row.colorInputId === color.id).map(row => colorLabel(color) + ': ' + row.input.sku))
    .filter((line, index, lines) => lines.indexOf(line) === index).sort(),
  Despesas: quote.expenses.map(row => row.title + ': ' + row.value.toFixed()).sort(),
  'Insumos extras': quote.inputs.map(row => row.input.sku + ' × ' + row.quantity.toFixed() + ' ' + symbolOf(row.input) + ' · ' + allocationNames[row.allocation]),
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
          id: true, sku: true, name: true, salePrice: true, marginPercent: true, printMinutes: true, quantity: true, ...colorChoiceSelect, ...productInclude,
          recipe: { select: { inputId: true, quantity: true } },
        },
        orderBy: { sku: 'asc' },
      }),
      this.db.companySettings.findUniqueOrThrow({ where: { id: 'default' }, select: { quoteValidityDays: true } }),
      // What can be an extra input: any active input. The panel leaves out the products of the quote itself.
      this.db.product.findMany({ where: { active: true, type: { isInput: true } }, select: { id: true, sku: true, name: true, ...productInclude }, orderBy: { sku: 'asc' } }),
      // Every color can enter an edited recipe, so each one comes with its brands.
      this.db.colorInput.findMany({ select: colorLabelSelect }),
    ]);
    const everyColor = { wastePercent: new Prisma.Decimal(0), recipe: [], colorRecipe: allColors.map(colorInput => ({ quantity: new Prisma.Decimal(0), colorInput })) };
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
        id: product.id, sku: product.sku, name: product.name, symbol: symbolOf(product), printMinutes: product.printMinutes, salePrice: product.salePrice,
        ...productColors(product, seeCosts),
        // The registered recipe starts the editor of a quote's recipe, so it follows the same permission.
        ...(seeCosts ? {
          marginPercent: product.marginPercent, wastePercent: product.wastePercent,
          // What a line may take from stock: the balance no open order holds.
          free: Prisma.Decimal.max(0, product.quantity.minus(reserved!(product.id))),
          recipe: {
            inputs: product.recipe.map(row => ({ inputId: row.inputId, quantity: row.quantity })),
            colors: product.colorRecipe.map(row => ({ colorInputId: row.colorInput.id, quantity: row.quantity })),
          },
        } : {}),
      })),
    };
  }

  /** Every product must be one an approval can produce, and inactive printers or methods only stay on a quote that already had them. */
  private async lines(tx: Prisma.TransactionClient, data: QuoteData, seeCosts: boolean, current?: LoadedQuote) {
    const ids = data.items.map(item => item.productId);
    if (new Set(ids).size !== ids.length) throw new ConflictException('Inclua cada produto apenas uma vez.');
    // A forecast books nothing, so plates may overlap here. The approval checks each printer's agenda.
    const slots = quoteSlotsOf(data, current?.plannedStart ?? null);
    const printers = await tx.printer.findMany({ where: { id: { in: [...new Set(slots.map(slot => slot.printerId))] } } });
    for (const slot of slots) {
      const printer = printers.find(row => row.id === slot.printerId);
      if (!printer || (!printer.active && !current?.slots.some(row => row.printerId === printer.id))) throw new ConflictException('Escolha uma impressora ativa.');
    }
    const paymentMethodId = data.paymentMethodId === undefined ? current?.paymentMethodId ?? null : data.paymentMethodId;
    if (paymentMethodId) {
      const method = await tx.paymentMethod.findUnique({ where: { id: paymentMethodId } });
      if (!method) throw new NotFoundException('Forma de pagamento não encontrada.');
      if (!method.active && paymentMethodId !== current?.paymentMethodId) throw new ConflictException('Escolha uma forma de pagamento ativa.');
    }
    if (!seeCosts && data.items.some(item => item.recipe !== undefined)) throw new ForbiddenException('Personalizar a ficha técnica exige acesso aos custos.');
    const recipes = await this.recipes(tx, data, current);
    const products = (await tx.product.findMany({ where: { id: { in: ids } }, include: recipeProductInclude }))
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
        recipeInputs: { create: recipe?.recipe.map(row => ({ inputId: row.inputId, quantity: storedDecimal(row.quantity) })) ?? [] },
        recipeColors: { create: recipe?.colorRecipe.map(row => ({ colorInputId: row.colorInputId, quantity: storedDecimal(row.quantity) })) ?? [] },
        // Without stock:view the margin cannot be seen, so it keeps what the quote or the product had.
        marginPercent: seeCosts && item.marginPercent !== undefined ? item.marginPercent : before ? before.marginPercent : product.marginPercent,
      };
    });
    // The approval always opens a production order, so the quote must produce something. A sale only from stock is not a quote.
    if (items.every(item => item.fromStock.eq(item.quantity))) throw new BadRequestException('O orçamento precisa de ao menos uma peça a produzir.');
    // The plates print only what is produced.
    const plates = plateContents(slots, items.map(item => ({
      productId: item.productId, quantity: item.quantity.minus(item.fromStock), sku: products.find(product => product.id === item.productId)!.sku,
    })));
    if (data.colorBrands?.length) requireBrands(products, data.colorBrands, (await rankedBrands(tx, products)).colors);
    const colorBrands = data.colorBrands ?? brandsInUse(products, current?.colorBrands ?? []);
    await requireExtras(tx, data.extraInputs, ids, current?.inputs.map(row => row.inputId));
    return {
      ...quoteSlotSummary(slots), paymentMethodId,
      customerName: data.customerName, customerContact: data.customerContact, title: data.title, description: data.description,
      details: data.details, deliveryDays: data.deliveryDays, notes: data.notes,
      slots: { create: quoteSlotRows(plates) },
      discountPercent: data.discountPercent ?? current?.discountPercent ?? 0,
      feePercent: data.feePercent === undefined ? current?.feePercent ?? null : data.feePercent,
      items: { create: items },
      colorBrands: { create: colorBrands.map(({ colorInputId, inputId }) => ({ colorInputId, inputId })) },
      expenses: { create: data.manualExpenses.map(row => ({ title: row.title, value: storedDecimal(row.value) })) },
      inputs: { create: data.extraInputs.map(row => ({ inputId: row.inputId, quantity: storedDecimal(row.quantity), allocation: row.allocation })) },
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
        recipes.set(item.productId, { recipe: kept.recipeInputs, colorRecipe: kept.recipeColors });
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
          return { productId: item.productId, inputId: input.id, quantity: storedDecimal(line.quantity), input };
        }),
        colorRecipe: colorLines.map(line => {
          const colorInput = colors.find(row => row.id === line.colorInputId);
          if (!colorInput) throw new NotFoundException('Cor não encontrada.');
          return { productId: item.productId, colorInputId: colorInput.id, quantity: storedDecimal(line.quantity), colorInput };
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

  /** Items, expenses and brands are rebuilt from the form, as nothing has moved yet. */
  update(id: string, data: QuoteData, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const before = await this.load(tx, id, 'edit');
      const values = await this.lines(tx, data, seeCosts, before);
      await tx.quoteItem.deleteMany({ where: { quoteId: id } });
      await tx.quoteExpense.deleteMany({ where: { quoteId: id } });
      await tx.quoteColorBrand.deleteMany({ where: { quoteId: id } });
      await tx.quoteInput.deleteMany({ where: { quoteId: id } });
      await tx.quoteSlot.deleteMany({ where: { quoteId: id } });
      const quote = withRecipes(await tx.quote.update({
        where: { id }, data: { ...values, ...(data.validUntil ? { validUntil: new Date(data.validUntil) } : {}) }, include: quoteInclude,
      }));
      auditChange(quoteValues(before), quoteValues(quote));
      return presentQuote(quote, seeCosts, await quotePricing(tx, [quote]));
    });
  }

  private decide(id: string, action: 'send' | 'reject', seeCosts: boolean) {
    return serial(this.db, async tx => {
      const before = await this.load(tx, id, action);
      const now = new Date();
      const quote = withRecipes(await tx.quote.update({
        where: { id }, data: action === 'send' ? { status: 'SENT', sentAt: now } : { status: 'REJECTED', decidedAt: now }, include: quoteInclude,
      }));
      auditChange({ 'Situação': quoteStatusNames[before.status] }, { 'Situação': quoteStatusNames[quote.status] });
      return presentQuote(quote, seeCosts, await quotePricing(tx, [quote]));
    });
  }

  send(id: string, seeCosts: boolean) { return this.decide(id, 'send', seeCosts); }
  reject(id: string, seeCosts: boolean) { return this.decide(id, 'reject', seeCosts); }

  /**
   * The planned order takes the quote's printer, time, items, brands, extra inputs, prices, margins, discount, payment and expenses.
   * A quote with the pieces ready skips it, so nothing is produced and the recipe, the plates and the expenses stay in the quote.
   */
  private orderFrom(tx: Prisma.TransactionClient, quote: LoadedQuote, chosen: Date[], userId: string) {
    if (chosen.length !== quote.slots.length) throw new BadRequestException('Informe o início de cada placa.');
    return this.orders.createIn(tx, {
      slots: quote.slots.map((slot, index) => ({ printerId: slot.printerId, minutes: slot.minutes, plannedStart: chosen[index], items: slot.items })),
      notes: ('Orçamento #' + quote.number + ' · ' + quote.customerName).slice(0, 500),
      discountPercent: quote.discountPercent, paymentMethodId: quote.paymentMethodId, feePercent: quote.feePercent,
      items: quote.items.map(item => ({
        productId: item.productId, quantity: item.quantity.minus(item.fromStock), fromStock: item.fromStock, salePrice: item.salePrice, marginPercent: item.marginPercent,
      })),
      manualExpenses: quote.expenses.map(row => ({ title: row.title, value: row.value })),
      // A recipe changed since then may have dropped a color, and its brand no longer matters.
      colorBrands: brandsInUse(quote.items.map(item => item.product), quote.colorBrands).map(({ colorInputId, inputId }) => ({ colorInputId, inputId })),
      extraInputs: quote.inputs.map(row => ({ inputId: row.inputId, quantity: row.quantity, allocation: row.allocation })),
    }, userId, true, editedRecipes(quote));
  }

  /** The draft sale takes the customer, the pieces, the prices and the conditions. The installments are set in the sale. */
  private saleFrom(tx: Prisma.TransactionClient, quote: LoadedQuote, userId: string, orderId: string | null) {
    return this.sales.createIn(tx, {
      customerName: quote.customerName, customerContact: quote.customerContact, notes: ('Orçamento #' + quote.number + ' · ' + quote.title).slice(0, 500),
      discountPercent: quote.discountPercent, paymentMethodId: quote.paymentMethodId, feePercent: quote.feePercent,
      items: quote.items.map(item => ({ productId: item.productId, quantity: item.quantity, salePrice: item.salePrice })), kits: [],
    }, userId, orderId);
  }

  /** The quote, the order and the sale are saved in one transaction, so a busy printer or a missing piece leaves the quote as it was. */
  approve(id: string, { mode, plannedStart, starts }: z.infer<typeof approveFields>, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const before = await this.load(tx, id, 'approve');
      const order = mode === 'SALE' ? null : await this.orderFrom(tx, before, starts ?? (plannedStart ? [plannedStart] : []), userId);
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
      if (quoteBlock(quote.status, 'approve')) throw new ConflictException('O orçamento #' + quote.number + ' já foi aprovado ou recusado.');
    }
    // One order line has one recipe, so the quotes must agree on it before the person adjusts the draft.
    sharedRecipes(ordered.flatMap(quote => quote.items.map(item => ({ ...item, quote }))));
    const draft = mergeQuotes(ordered.map(quote => {
      const products = quote.items.map(item => item.product);
      const colors = products.flatMap(product => product.colorRecipe.map(row => row.colorInput));
      return {
        ...quote,
        items: quote.items.map(item => ({ ...item, marginPercent: seeCosts ? item.marginPercent : null })),
        colorBrands: brandsInUse(products, quote.colorBrands).map(row => ({
          colorInputId: row.colorInputId, inputId: row.inputId, sku: row.input.sku, color: colorLabel(colors.find(color => color.id === row.colorInputId)!),
        })),
      };
    }));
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
// The type comes from the checked extension, never from what the browser declared.
const image = (file: Awaited<ReturnType<FileService['open']>>) => new StreamableFile(file.content, { type: imageType(file.name), disposition: 'inline', length: file.size });

@Controller('quotes')
export class QuoteController {
  constructor(@Inject(QuoteService) private quotes: QuoteService) {}

  @Require('quotes:view')
  @Get()
  overview(@Req() request: Authenticated, @Query() query: unknown) { return this.quotes.overview(parse(listFields, query), seesCosts(request)); }

  /** The same agenda as the orders, which shows only numbers and times, for who quotes a deadline without seeing the production. */
  @Require('quotes:view')
  @Get('schedule')
  schedule(@Query() query: unknown) { return this.quotes.schedule(parse(scheduleQuery, query)); }

  @Require('quotes:view')
  @Get('letterhead')
  letterhead() { return this.quotes.letterhead(); }

  @Require('quotes:view')
  @Get('letterhead/logo')
  @Header('X-Content-Type-Options', 'nosniff')
  async logo() { return image(await this.quotes.logo()); }

  @Require('quotes:view')
  @Get('products/:id/image')
  @Header('X-Content-Type-Options', 'nosniff')
  async productImage(@Param('id') id: string) { return image(await this.quotes.productImage(parse(idField, id))); }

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

  /** Approving opens an order, a sale or both, and each one needs the permission to operate its module. */
  @Require('quotes:operate')
  @Audit('Aprovar orçamento')
  @Post(':id/approve')
  @HttpCode(200)
  approve(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    const data = parse(approveFields, body);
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
