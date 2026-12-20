import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Inject, Injectable, NotFoundException, Param, Patch, Post, Query, Req,
} from '@nestjs/common';
import { Prisma, ProductionStatus } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { canAccess } from '../access/security';
import { Audit, auditChange, auditContext } from '../audit/recorder';
import { marginField, productInclude } from '../catalog/catalog';
import { Database, dayRange, idField, listFilter, nonnegative, parse, positive, serial, sortField, storedDecimal, symbolOf } from '../shared';
import { allocate, printerHourCost, productionBudget, salePricing, sumValues } from '../stock/cost';
import { StockService } from '../stock/stock';
import { InputUse, resolveExpenses, suggestedExpense } from './expenses';
import { allocateExtras, extraInputsField, mergeExtras, requireExtras } from './extras';
import { approveIntoOrder, importedRecipes } from '../quotes/import';
import { followOrder, settleSale } from '../sales/delivery';
import { matchingProductIds, orderSearch } from './order-search';
import { ColorKey, ColorMember, colorLabel, colorLabelSelect, colorMembersById } from '../catalog/colors';
import { BrandPick, brandPicker, colorBrandsField, colorChoices, colorChoiceSelect, productColors } from './brands';
import { PlanRow, planExpenses, setInputTotals, splitColor, substituteInputs } from './plan';
import { orderSale, saleFields, saleResult } from './sale';
import { busyWithin, findClash, Period } from './schedule';
import {
  forecastFields, forecastWhere, forecastWithin, orderSlotsField, possibleSlotClashes, requireApartSlots, SlotPlan, slotAsOrder, slotRows,
  plateContents, slotScheduleFields, slotsMachineCost, slotsOf, slotSummary, slotValues,
} from './slots';
import { endedItems, orderClosing, plateClosing, PlateClosing, plateShares, replacement } from './plates';

/** The products a plate may print, with the quantity the plates must add up to. */
const plateProducts = (items: { productId: string; quantity: Prisma.Decimal }[], products: { id: string; sku: string }[]) =>
  items.map(item => ({ productId: item.productId, quantity: item.quantity, sku: products.find(product => product.id === item.productId)?.sku ?? item.productId }));

const dateField = z.iso.datetime().transform(value => new Date(value));
export const minutesField = z.number().int().positive().max(1000000);
const expenseTitle = z.string().trim().min(1, 'Informe o título da despesa').max(120);
export const manualExpenses = z.array(z.object({ title: expenseTitle, value: nonnegative })).max(50);
const orderFields = {
  /** One printer, start and time, or `slots` when the order prints several plates. */
  printerId: idField.optional(), plannedStart: dateField.optional(), estimatedMinutes: minutesField.optional(),
  slots: orderSlotsField,
  notes: z.string().trim().max(500).optional(),
  ...saleFields,
  /** `quantity` is what the order produces, and `fromStock` the pieces it takes from stock on top of it. */
  items: z.array(z.object({
    productId: idField, quantity: nonnegative, fromStock: nonnegative.optional(), salePrice: positive.nullable().optional(), marginPercent: marginField.nullable().optional(),
  })).min(1).max(50),
  /** Reaches the recipe colors of products entering the order. The ones already in it change through `colorSplits`. */
  colorBrands: colorBrandsField.default([]),
  /** Inputs outside the recipes. On an edit they are added to what the order already consumes. */
  extraInputs: extraInputsField,
};
/** `quoteIds` are the quotes the order came from: creating it approves them. */
const createFields = z.object({
  ...orderFields, manualExpenses: manualExpenses.default([]),
  quoteIds: z.array(idField).max(20).refine(ids => new Set(ids).size === ids.length, 'Escolha cada orçamento uma vez').default([]),
});
export type OrderCreate = z.infer<typeof createFields>;
/** Inputs are named by their id before the swap. A blank field of the form simply is not sent, so what was not touched stays. */
export const updateFields = z.object({
  ...orderFields,
  manualExpenses: manualExpenses.optional(),
  inputExpenses: z.array(z.object({ inputId: idField, value: nonnegative.nullable() })).max(200).default([]),
  replacements: z.array(z.object({ inputId: idField, substituteId: idField })).max(50).default([]),
  inputs: z.array(z.object({ inputId: idField, planned: positive })).max(200).default([]),
  /** Brands and totals of a recipe color across the whole order. Each product keeps its share of the color. */
  colorSplits: z.array(z.object({
    colorInputId: idField, lines: z.array(z.object({ inputId: idField, planned: positive })).min(1).max(20),
  })).max(50).default([]),
});
/** Without a plate, the first one still waiting starts. */
const startFields = z.object({ startedAt: dateField.optional(), position: z.number().int().min(1).max(20).optional() });
const positionField = z.coerce.number().int().min(1).max(20);
/** Lost pieces go back to a plate that has not started, or to a new plate with its own printer and time. */
const replaceFields = z.object({
  productId: idField, quantity: positive, position: z.number().int().min(1).max(20).optional(),
  slot: z.object({ printerId: idField, plannedStart: dateField, minutes: minutesField }).optional(),
}).refine(data => (data.position === undefined) !== (data.slot === undefined), 'Escolha uma placa que ainda não começou ou crie uma nova.');
const usedField = z.array(z.object({ inputId: idField, used: nonnegative })).max(200);
export const finishFields = z.object({
  finishedAt: dateField, printMinutes: minutesField.optional(), absorbLoss: z.boolean().default(false), shipOut: z.boolean().default(false),
  items: z.array(z.object({ productId: idField, lost: nonnegative })).max(50).default([]), inputs: usedField.default([]),
});
const cancelFields = z.object({ inputs: usedField.default([]) });
type Finish = z.infer<typeof finishFields>;

export const orderInclude = {
  printer: true, paymentMethod: true, user: { select: { name: true } },
  slots: { orderBy: { position: 'asc' }, include: { printer: true, items: { orderBy: { productId: 'asc' }, include: { product: { select: { sku: true } } } }, inputs: true } },
  expenses: { orderBy: { title: 'asc' } },
  sale: { select: { id: true, number: true, status: true, deliveredAt: true } },
  items: {
    orderBy: { productId: 'asc' },
    include: {
      product: { select: { sku: true, name: true, currentCost: true, ...productInclude } },
      consumption: {
        orderBy: { inputId: 'asc' },
        include: {
          input: { select: { sku: true, name: true, brand: { select: { name: true } }, currentCost: true, lastPurchaseExpense: true, ...productInclude } },
          originalInput: { select: { sku: true } },
          colorInput: { select: colorLabelSelect },
        },
      },
    },
  },
} as const;
export type LoadedOrder = Prisma.ProductionOrderGetPayload<{ include: typeof orderInclude }>;
const statusNames = { PLANNED: 'Planejada', PRINTING: 'Em impressão', DONE: 'Concluída', CANCELED: 'Cancelada' } as const;

/** One line per input, with the exact sums the panel shows. */
export function orderInputs(order: LoadedOrder) {
  const inputs = new Map<string, {
    inputId: string; sku: string; name: string; brand: string | null; symbol: string; familyId: string; planned: Prisma.Decimal; used: Prisma.Decimal | null;
    /** What the open plates still hold of the plan: the planned amount minus the share of the plates already ended. */
    held: Prisma.Decimal;
    parts: { productId: string; planned: Prisma.Decimal; colorInputId: string | null }[]; replaces: string[];
    colors: (ColorKey & { id: string; label: string })[];
  }>();
  for (const row of order.items.flatMap(item => item.consumption)) {
    const line = inputs.get(row.inputId) ?? {
      inputId: row.inputId, sku: row.input.sku, name: row.input.name, brand: row.input.brand?.name ?? null, symbol: symbolOf(row.input), familyId: row.input.unit.familyId,
      planned: new Prisma.Decimal(0), used: null, held: new Prisma.Decimal(0), parts: [], replaces: [], colors: [],
    };
    line.planned = line.planned.plus(row.planned);
    line.held = line.held.plus(row.planned).minus(row.released);
    line.parts.push({ productId: row.productId, planned: row.planned, colorInputId: row.colorInputId });
    if (row.colorInput && !line.colors.some(color => color.id === row.colorInput!.id)) {
      const { id, typeId, groupId, colorId } = row.colorInput;
      line.colors.push({ id, typeId, groupId, colorId, label: colorLabel(row.colorInput) });
    }
    if (row.originalInput && !line.replaces.includes(row.originalInput.sku)) line.replaces.push(row.originalInput.sku);
    if (row.used !== null) line.used = (line.used ?? new Prisma.Decimal(0)).plus(row.used);
    inputs.set(row.inputId, line);
  }
  return [...inputs.values()];
}

/** What each input consumes in the order, with the purchase expense that the suggestion multiplies. */
function inputUses(order: LoadedOrder, used?: Map<string, Prisma.Decimal>) {
  const uses = new Map<string, InputUse>();
  for (const row of order.items.flatMap(item => item.consumption)) {
    const seen = uses.get(row.inputId);
    uses.set(row.inputId, { unitExpense: row.input.lastPurchaseExpense, quantity: (seen?.quantity ?? new Prisma.Decimal(0)).plus(row.planned) });
  }
  if (used) for (const [inputId, quantity] of used) uses.set(inputId, { unitExpense: uses.get(inputId)?.unitExpense ?? null, quantity });
  return uses;
}

/** A closed order keeps what was frozen. An open one follows the consumption and the last purchase. */
const currentExpenses = (order: LoadedOrder) => order.status === 'DONE' || order.status === 'CANCELED'
  ? order.expenses.map(row => ({ ...row, suggested: null as Prisma.Decimal | null }))
  : resolveExpenses(order.expenses, inputUses(order));

const orderFee = (order: LoadedOrder) => order.feePercent ?? order.paymentMethod?.feePercent ?? new Prisma.Decimal(0);

/**
 * What the pieces from stock cost the sale: the average frozen at the end, or today's average while the order is open.
 * They were not produced, so they stay out of the production cost and only enter the sale result.
 */
export const stockPiecesCost = (order: LoadedOrder) => sumValues(order.items.filter(item => item.fromStock.gt(0))
  .map(item => item.fromStock.times((order.status === 'DONE' ? item.stockUnitCost : item.product.currentCost) ?? 0))).toDecimalPlaces(12);

/** A linked sale, even a canceled one, takes the revenue out of the order, so its pieces only leave through a sale. */
function requireSaleShipment(order: LoadedOrder, data: Finish) {
  if (data.shipOut && order.sale) throw new BadRequestException('As peças desta ordem saem do estoque pelo módulo de Vendas. Conclua a ordem sem a saída direta.');
}

/** Sale of an order: live until it finishes, then the frozen values. Profit and margin reveal the cost, so they need stock:view. */
function presentSale(order: LoadedOrder, seeCosts: boolean, production: Prisma.Decimal | null) {
  const cost = production && production.plus(stockPiecesCost(order));
  const live = () => orderSale(order.items.map(item => ({ quantity: item.planned.plus(item.fromStock), salePrice: item.salePrice })), order.discountPercent, orderFee(order));
  const frozen = () => order.saleGross === null ? null : {
    gross: order.saleGross, discount: order.saleDiscount!, total: order.saleTotal!, fee: order.saleFee!, net: order.saleNet!,
    partial: order.items.some(item => item.salePrice === null),
  };
  // The linked sale holds the revenue, so the order does not show a second one.
  const values = order.sale ? null : order.status === 'DONE' ? frozen() : order.status === 'CANCELED' ? null : live();
  return {
    discountPercent: order.discountPercent, paymentMethodId: order.paymentMethodId, paymentName: order.paymentName ?? order.paymentMethod?.name ?? null,
    feePercent: orderFee(order), customFee: order.feePercent !== null,
    values: values && { ...values, ...(seeCosts && cost ? saleResult(values, cost) : {}) },
  };
}

/** Fields are listed one by one, so a new cost column stays private until it is added to the stock:view block. */
export function presentOrder(order: LoadedOrder, seeCosts: boolean, estimatedCost: Prisma.Decimal | null = null) {
  return {
    id: order.id, number: order.number, revision: order.revision, status: order.status, printerId: order.printerId, userId: order.userId, user: order.user, notes: order.notes,
    createdAt: order.createdAt, plannedStart: order.plannedStart, estimatedMinutes: order.estimatedMinutes, expectedEnd: order.expectedEnd,
    startedAt: order.startedAt, finishedAt: order.finishedAt, printMinutes: order.printMinutes, absorbLoss: order.absorbLoss,
    printer: { id: order.printer.id, name: order.printer.name }, inputs: orderInputs(order),
    slots: order.slots.map(slot => ({
      position: slot.position, printer: { id: slot.printer.id, name: slot.printer.name }, plannedStart: slot.plannedStart, minutes: slot.minutes,
      expectedEnd: slot.expectedEnd, startedAt: slot.startedAt, finishedAt: slot.finishedAt, printMinutes: slot.printMinutes,
      absorbLoss: slot.absorbLoss,
      items: slot.items.map(item => ({
        productId: item.productId, quantity: item.quantity, lost: item.lost,
        ...(seeCosts ? { unitCost: item.unitCost, totalCost: item.totalCost, lossCost: item.lossCost } : {}),
      })),
      // An open plate shows its share of the plan, which its finish form starts from. An ended one shows what it used.
      inputs: slot.finishedAt
        ? slot.inputs.map(row => ({ productId: row.productId, inputId: row.inputId, planned: row.planned, used: row.used }))
        : order.status === 'PRINTING' || order.status === 'PLANNED'
          ? plateShares(order, slot).map(row => ({ productId: row.productId, inputId: row.inputId, planned: row.planned, used: null })) : [],
      ...(seeCosts ? { machineCost: slot.machineCost } : {}),
    })),
    sale: presentSale(order, seeCosts, estimatedCost ?? order.totalCost),
    linkedSale: order.sale && { id: order.sale.id, number: order.sale.number, status: order.sale.status },
    expenses: currentExpenses(order).filter(row => row.source === 'MANUAL' || row.edited || row.value.gt(0)).map(row => ({
      id: row.id, source: row.source, inputId: row.inputId, title: row.title, value: row.value, edited: row.edited, suggested: row.suggested,
    })),
    items: order.items.map(item => ({
      orderId: item.orderId, productId: item.productId, planned: item.planned, fromStock: item.fromStock, good: item.good, lost: item.lost,
      sku: item.product.sku, name: item.product.name, symbol: symbolOf(item.product), salePrice: item.salePrice,
      ...(seeCosts ? {
        unitCost: item.unitCost, totalCost: item.totalCost, lossCost: item.lossCost, expenseCost: item.expenseCost, marginPercent: item.marginPercent,
        stockUnitCost: order.status === 'DONE' ? item.stockUnitCost : item.fromStock.gt(0) ? item.product.currentCost : null,
      } : {}),
    })),
    ...(seeCosts ? {
      powerWatts: order.powerWatts, energyRate: order.energyRate, hourlyCost: order.hourlyCost,
      machineCost: order.machineCost, expenseCost: order.expenseCost, totalCost: order.totalCost, lossCost: order.lossCost,
    } : {}),
  };
}

const costingRows = (order: LoadedOrder) => order.items.flatMap(item => item.consumption.map(row => ({
  productId: row.productId, inputId: row.inputId, planned: row.planned, familyId: row.input.unit.familyId, unitCost: row.input.currentCost,
})));

/** Live estimate of a planned order. Only totals leave the API, never the average cost of each input. */
function orderBudget(order: LoadedOrder, energyRate: Prisma.Decimal) {
  if (order.status !== 'PLANNED') return null;
  const budget = productionBudget({
    items: order.items.map(item => ({ productId: item.productId, planned: item.planned })), rows: costingRows(order),
    minutes: order.estimatedMinutes, hourCost: printerHourCost(order.printer.powerWatts, energyRate, order.printer.hourlyCost),
    machineCost: slotsMachineCost(order.slots, energyRate), expenses: currentExpenses(order),
  });
  const missing = order.items.flatMap(item => item.consumption).filter(row => row.input.currentCost === null).map(row => row.input.sku);
  return {
    ...budget, missingCost: [...new Set(missing)].sort(),
    items: budget.items.map(row => {
      const item = order.items.find(line => line.productId === row.productId)!;
      return { ...row, ...salePricing(item.salePrice, row.unitCost, item.marginPercent) };
    }),
  };
}

/** The plate the order-level routes end: the only one still open once the others ended. */
function lastOpenPlate(order: LoadedOrder) {
  if (order.status !== 'PRINTING') throw new ConflictException('Só uma ordem em impressão pode ser concluída.');
  const open = order.slots.filter(slot => !slot.finishedAt);
  if (open.some(slot => !slot.startedAt)) throw new ConflictException('Inicie todas as placas antes de concluir a ordem.');
  if (open.length !== 1) throw new ConflictException('Mais de uma placa ainda imprime. Termine cada uma em Terminar placa.');
  return open[0].position;
}

const skuOf = (order: LoadedOrder, productId: string) => order.items.find(item => item.productId === productId)?.product.sku
  ?? order.items.flatMap(item => item.consumption).find(row => row.inputId === productId)?.input.sku ?? productId;

export const recipeProductInclude = {
  type: true, recipe: { include: { input: true } }, colorRecipe: { include: { colorInput: { select: colorLabelSelect } } },
} as const satisfies Prisma.ProductInclude;
export type RecipeProduct = Prisma.ProductGetPayload<{ include: typeof recipeProductInclude }>;

export function requireManufactured(product: RecipeProduct | undefined) {
  if (!product) throw new NotFoundException('Produto não encontrado.');
  if (!product.active || !product.type.isManufactured) throw new ConflictException(product.sku + ' não é um produto fabricado ativo.');
  return product;
}

/** A product can only enter an order or a quote with a recipe whose exact inputs are all active. */
export function requireRecipe(product: RecipeProduct) {
  if (!product.recipe.length && !product.colorRecipe.length) throw new ConflictException(product.sku + ' ainda não tem ficha técnica.');
  const inactive = product.recipe.find(row => !row.input.active);
  if (inactive) throw new ConflictException('Insumo inativo na ficha de ' + product.sku + ': ' + inactive.input.sku + '.');
}

/** What a new line of the order consumes, from the product's recipe with its waste. Each color gets brands from the picker. */
export function recipeConsumption(product: RecipeProduct, quantity: Prisma.Decimal, pick: BrandPick) {
  requireRecipe(product);
  const factor = product.wastePercent.div(100).plus(1);
  const needed = (amount: Prisma.Decimal) => storedDecimal(amount.times(quantity).times(factor).toDecimalPlaces(12));
  const exact = new Set(product.recipe.map(row => row.inputId));
  return [
    ...product.recipe.map(row => ({ inputId: row.inputId, planned: needed(row.quantity), colorInputId: null })),
    ...product.colorRecipe.flatMap(row => pick(row.colorInput, needed(row.quantity), exact).map(line => ({ ...line, colorInputId: row.colorInputId }))),
  ];
}

/** An exact input and a color brand on the same product would be the same line twice. */
function requireDistinctLines(rows: PlanRow[], names: Map<string, string>) {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.productId + '|' + row.inputId;
    if (seen.has(key)) throw new BadRequestException((names.get(row.inputId) ?? 'Um insumo') + ' já é usado por outra linha do mesmo produto. Escolha outra marca.');
    seen.add(key);
  }
}

/** The pieces a line takes from stock, as the audit shows them. */
const stockText = (item: { fromStock: Prisma.Decimal }) => item.fromStock.gt(0) ? ' + ' + item.fromStock.toFixed() + ' do estoque' : '';
/** The pieces sold for a line: the good ones produced and the ones taken from stock. */
export const soldPieces = (good: Prisma.Decimal, item: { fromStock: Prisma.Decimal }) => good.plus(item.fromStock);

const inputValues = (order: LoadedOrder) => orderInputs(order).map(input => input.sku + ' × ' + input.planned.toFixed()
  + (input.replaces.length ? ' (substitui ' + input.replaces.join(', ') + ')' : '')
  + (input.colors.length ? ' (por cor ' + input.colors.map(color => color.label).join(', ') + ')' : '')).sort();

/** Readable picture of a planned order, so the audit shows what an edit changed. */
const planValues = (order: LoadedOrder) => ({
  Impressora: order.printer.name, 'Início previsto': order.plannedStart.toISOString(), 'Tempo (min)': order.estimatedMinutes, 'Observação': order.notes,
  Placas: slotValues(order.slots),
  Produtos: order.items.map(item => item.product.sku + ' × ' + item.planned.toFixed() + stockText(item) + ' · preço ' + (item.salePrice?.toFixed() ?? '—')).sort(),
  Insumos: inputValues(order),
  Despesas: currentExpenses(order).filter(row => row.value.gt(0)).map(row => row.title + ': ' + row.value.toFixed()).sort(),
  'Desconto (%)': order.discountPercent.toFixed(), 'Forma de pagamento': order.paymentMethod?.name ?? null, 'Taxa (%)': order.feePercent?.toFixed() ?? null,
});

const orderPageSize = 50;
const filterField = <T extends z.ZodType>(field: T) => z.preprocess(value => value === '' ? undefined : value, field.optional());
const orderListFields = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  sort: sortField(['start', 'number', 'printer', 'status'] as const).optional(),
  status: listFilter(z.enum(ProductionStatus)), printerId: listFilter(idField),
  from: filterField(z.iso.date()), to: filterField(z.iso.date()), search: filterField(z.string().trim().max(120)),
}).refine(({ from, to }) => !from || !to || from <= to, 'O início do período não pode ser depois do fim');
type OrderList = z.infer<typeof orderListFields>;
type OrderSort = OrderList['sort'];

/** The period follows the same start the list shows: the real one once printing began. */
function orderWhere({ status, printerId, from, to }: OrderList, found: { number: number | null; productIds: string[] } | null): Prisma.ProductionOrderWhereInput {
  const start = dayRange(from, to);
  return {
    ...(status ? { status: { in: status } } : {}), ...(printerId ? { slots: { some: { printerId: { in: printerId } } } } : {}),
    AND: [
      ...(start ? [{ OR: [{ startedAt: start }, { startedAt: null, plannedStart: start }] }] : []),
      ...(found ? [{ OR: [
        { items: { some: { productId: { in: found.productIds } } } },
        ...(found.number === null ? [] : [{ number: found.number }]),
      ] }] : []),
    ],
  };
}
const panelDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' });
const maxScheduleDays = 62;
export const scheduleQuery = z.object({
  printerId: idField, from: dateField, to: dateField, ignoreOrderId: idField.optional(), ignoreQuoteId: idField.optional(),
}).refine(({ from, to }) => to > from && to.getTime() - from.getTime() <= maxScheduleDays * 86_400_000, 'Período inválido para a agenda.');

@Injectable()
export class ProductionOrderService {
  constructor(@Inject(Database) private db: Database, @Inject(StockService) private stock: StockService) {}

  private async load(tx: Prisma.TransactionClient, id: string) {
    const order = await tx.productionOrder.findUnique({ where: { id }, include: orderInclude });
    if (!order) throw new NotFoundException('Ordem de produção não encontrada.');
    auditContext({ Ordem: order.number });
    return order;
  }

  private energyRate(tx: Prisma.TransactionClient) {
    return tx.productionSettings.findUniqueOrThrow({ where: { id: 'default' } }).then(settings => settings.energyRate);
  }

  /** Every plate of every order that may hold the printer in the period. */
  private async ordersAround(tx: Prisma.TransactionClient, printerId: string, period: Period, ignoreId?: string) {
    const slots = await tx.productionSlot.findMany({
      where: { printerId, ...(ignoreId ? { orderId: { not: ignoreId } } : {}), ...possibleSlotClashes(period) },
      select: slotScheduleFields, orderBy: [{ order: { number: 'asc' } }, { position: 'asc' }],
    });
    return slots.map(slotAsOrder);
  }

  /**
   * Only numbers and times leave here, so the calendar reveals nothing about costs, products or customers.
   * Open quotes come apart as a forecast: they book nothing and never block a start.
   */
  async schedule({ printerId, from, to, ignoreOrderId, ignoreQuoteId }: z.infer<typeof scheduleQuery>) {
    const window = { start: from, end: to };
    const [orders, quotes] = await Promise.all([
      this.ordersAround(this.db, printerId, window, ignoreOrderId),
      this.db.quoteSlot.findMany({ where: forecastWhere(printerId, window, ignoreQuoteId), select: forecastFields }),
    ]);
    return { busy: busyWithin(orders, window, new Date()), forecast: forecastWithin(quotes, window) };
  }

  /** Runs inside the serializable transaction, so two people cannot book the same time at once. */
  private async requireFreeSlot(tx: Prisma.TransactionClient, printerId: string, start: Date, minutes: number, ignoreId?: string) {
    const period = { start, end: new Date(start.getTime() + minutes * 60000) };
    const clash = findClash(await this.ordersAround(tx, printerId, period, ignoreId), period, new Date());
    if (clash) {
      const name = 'pela ordem #' + clash.order.number + (clash.order.plate ? ' (placa ' + clash.order.plate + ')' : '');
      throw new ConflictException('A impressora está ocupada ' + name + ', de ' + panelDate.format(clash.busy.start) + ' até ' + panelDate.format(clash.busy.end) + '.');
    }
  }

  /**
   * Checks the plates of an order: active printers (an inactive one only stays where it was), no overlap among them,
   * and a free printer for each plate that moved. Orders saved before this rule may overlap, and keeping their time stays allowed.
   */
  private async requireSlots(tx: Prisma.TransactionClient, slots: SlotPlan[], current?: LoadedOrder) {
    requireApartSlots(slots);
    const printers = await tx.printer.findMany({ where: { id: { in: [...new Set(slots.map(slot => slot.printerId))] } } });
    for (const slot of slots) {
      const printer = printers.find(row => row.id === slot.printerId);
      if (!printer || (!printer.active && !current?.slots.some(row => row.printerId === printer.id))) throw new ConflictException('Escolha uma impressora ativa.');
      const kept = current?.slots.some(row => row.printerId === slot.printerId && row.plannedStart.getTime() === slot.plannedStart.getTime() && row.minutes === slot.minutes);
      if (!kept) await this.requireFreeSlot(tx, slot.printerId, slot.plannedStart, slot.minutes, current?.id);
    }
    return printers;
  }

  /** The start is the real one once printing began. Prisma cannot sort by that fallback, so only the dates are read to pick the page. */
  private async ordersPage(page: number, sort: OrderSort, where: Prisma.ProductionOrderWhereInput) {
    const skip = (page - 1) * orderPageSize;
    if (sort && sort.key !== 'start') {
      const orderBy: Prisma.ProductionOrderOrderByWithRelationInput[] = sort.key === 'number' ? [{ number: sort.direction }]
        : [sort.key === 'printer' ? { printer: { name: sort.direction } } : { status: sort.direction }, { number: 'desc' }];
      return this.db.productionOrder.findMany({ where, include: orderInclude, orderBy, skip, take: orderPageSize });
    }
    const sign = sort?.direction === 'asc' ? 1 : -1;
    const startOf = (row: { startedAt: Date | null; plannedStart: Date }) => (row.startedAt ?? row.plannedStart).getTime();
    const dates = await this.db.productionOrder.findMany({ where, select: { id: true, number: true, startedAt: true, plannedStart: true } });
    const ids = dates.sort((a, b) => sign * (startOf(a) - startOf(b)) || b.number - a.number).slice(skip, skip + orderPageSize).map(row => row.id);
    const orders = await this.db.productionOrder.findMany({ where: { id: { in: ids } }, include: orderInclude });
    const byId = new Map(orders.map(order => [order.id, order]));
    return ids.flatMap(id => byId.get(id) ?? []);
  }

  async overview(filters: OrderList, seeCosts: boolean) {
    const { page, sort } = filters;
    const term = filters.search ? orderSearch(filters.search) : null;
    const where = orderWhere(filters, term && { number: term.number, productIds: await matchingProductIds(this.db, term.pattern) });
    const [energyRate, orders, total, printers, filterPrinters, products, paymentMethods, inputs] = await Promise.all([
      this.energyRate(this.db),
      this.ordersPage(page, sort, where),
      this.db.productionOrder.count({ where }),
      this.db.printer.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      // An inactive printer leaves the form, but its past orders can still be looked up.
      this.db.printer.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      this.db.product.findMany({
        where: { active: true, type: { isManufactured: true }, OR: [{ recipe: { some: {} } }, { colorRecipe: { some: {} } }] },
        select: { id: true, sku: true, name: true, salePrice: true, marginPercent: true, printMinutes: true, ...colorChoiceSelect, ...productInclude }, orderBy: { sku: 'asc' },
      }),
      this.db.paymentMethod.findMany({ where: { active: true }, select: { id: true, name: true, feePercent: true }, orderBy: { name: 'asc' } }),
      this.db.product.findMany({
        where: { active: true, type: { isInput: true } }, select: { id: true, sku: true, name: true, typeId: true, groupId: true, colorId: true, ...productInclude }, orderBy: { sku: 'asc' },
      }),
    ]);
    return {
      colors: await colorChoices(this.db, products, seeCosts),
      orders: orders.map(order => {
        const budget = seeCosts ? orderBudget(order, energyRate) : null;
        return { ...presentOrder(order, seeCosts, budget?.totalCost ?? null), budget };
      }),
      page, pageSize: orderPageSize, total, printers, filterPrinters, paymentMethods,
      inputs: inputs.map(input => ({
        id: input.id, sku: input.sku, name: input.name, symbol: symbolOf(input), familyId: input.unit.familyId, typeId: input.typeId, groupId: input.groupId, colorId: input.colorId,
      })),
      products: products.map(product => ({
        id: product.id, sku: product.sku, name: product.name, symbol: symbolOf(product), printMinutes: product.printMinutes, ...productColors(product, seeCosts),
        ...(seeCosts ? { salePrice: product.salePrice, marginPercent: product.marginPercent } : {}),
      })),
    };
  }

  create(data: OrderCreate, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.createIn(tx, data, userId, seeCosts, await importedRecipes(tx, data.quoteIds));
      const numbers = await approveIntoOrder(tx, data.quoteIds, order.id);
      if (numbers.length) auditChange(null, { 'Orçamentos aprovados': numbers.map(number => '#' + number) });
      return { ...order, quotes: numbers };
    });
  }

  /** Runs inside the caller's transaction, so an approved quote and its order are saved together or not at all. */
  /** `recipes` are recipes edited in the quotes, which replace the registered ones of their products. */
  async createIn(
    tx: Prisma.TransactionClient, data: Omit<OrderCreate, 'quoteIds'>, userId: string, seeCosts: boolean,
    recipes = new Map<string, Pick<RecipeProduct, 'recipe' | 'colorRecipe'>>(),
  ) {
    const ids = data.items.map(item => item.productId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Inclua cada produto apenas uma vez.');
    const slots = slotsOf(data);
    const printers = await this.requireSlots(tx, slots);
    const printer = printers.find(row => row.id === slots[0].printerId)!;
    const payment = await this.paymentMethod(tx, data.paymentMethodId);
    const products = (await tx.product.findMany({ where: { id: { in: ids } }, include: recipeProductInclude })).map(product => ({ ...product, ...recipes.get(product.id) }));
    const brands = await brandPicker(tx, products, data.colorBrands);
    const plates = plateContents(slots, plateProducts(data.items, products));
    const extras = await requireExtras(tx, data.extraInputs, ids);
    await this.requireStockPieces(tx, data.items, products);
    const lines = data.items.map(item => {
      const product = requireManufactured(products.find(row => row.id === item.productId));
      return {
        productId: product.id, planned: storedDecimal(item.quantity), fromStock: storedDecimal(item.fromStock ?? new Prisma.Decimal(0)),
        // The registered price and margin are the starting point. Changing them here affects only this order.
        salePrice: item.salePrice === undefined ? product.salePrice : item.salePrice && storedDecimal(item.salePrice),
        marginPercent: !seeCosts || item.marginPercent === undefined ? product.marginPercent : item.marginPercent,
        recipe: item.quantity.gt(0) ? recipeConsumption(product, item.quantity, brands.pick).map(row => ({ ...row, productId: product.id, originalInputId: null })) : [],
      };
    });
    const consumption = mergeExtras(lines.flatMap(line => line.recipe), allocateExtras(lines, data.extraInputs)).filter(row => row.planned.gt(0));
    const items = lines.map(({ recipe, ...line }) => ({
      ...line,
      consumption: { create: consumption.filter(row => row.productId === line.productId)
        .map(row => ({ inputId: row.inputId, planned: row.planned, colorInputId: row.colorInputId })) },
    }));
    const needed = new Map<string, InputUse & { sku: string }>();
    for (const item of items) {
      const product = products.find(row => row.id === item.productId)!;
      for (const row of item.consumption.create) {
        const input = product.recipe.find(line => line.inputId === row.inputId)?.input ?? brands.members.get(row.inputId) ?? extras.find(line => line.id === row.inputId)!;
        needed.set(row.inputId, { sku: input.sku, unitExpense: input.lastPurchaseExpense, quantity: (needed.get(row.inputId)?.quantity ?? new Prisma.Decimal(0)).plus(row.planned) });
      }
    }
    const expenses = [
      ...[...needed].map(([inputId, use]) => ({ source: 'INPUT' as const, inputId, title: 'Despesas de compra · ' + use.sku, value: suggestedExpense(use) })),
      ...data.manualExpenses.map(row => ({ source: 'MANUAL' as const, title: row.title, value: storedDecimal(row.value), edited: true })),
    ];
    const order = await tx.productionOrder.create({
      data: {
        ...slotSummary(slots), slots: { create: slotRows(plates) }, userId, notes: data.notes || null, items: { create: items },
        discountPercent: data.discountPercent ?? 0, paymentMethodId: payment?.id ?? null, feePercent: data.feePercent ?? null,
        expenses: { create: expenses },
      },
      include: orderInclude,
    });
    auditChange(null, {
      Ordem: order.number, Impressora: printer.name, 'Situação': statusNames.PLANNED, Placas: slotValues(order.slots),
      Produtos: order.items.map(item => item.product.sku + ' × ' + item.planned.toFixed() + stockText(item)).sort(), Insumos: inputValues(order),
      'Desconto (%)': order.discountPercent.toFixed(), 'Forma de pagamento': payment?.name ?? null,
      Despesas: expenses.filter(row => row.value.gt(0)).map(row => row.title + ': ' + row.value.toFixed()).sort(),
    });
    return presentOrder(order, seeCosts);
  }

  /** A planned order has moved nothing yet, so its lines are rebuilt from what the edit decided. */
  update(id: string, data: z.infer<typeof updateFields>, seeCosts: boolean) {
    const ids = data.items.map(item => item.productId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Inclua cada produto apenas uma vez.');
    const replacements = new Map(data.replacements.map(row => [row.inputId, row.substituteId]));
    if (replacements.size !== data.replacements.length) throw new BadRequestException('Escolha um único substituto para cada insumo.');
    return serial(this.db, async tx => {
      const order = await this.load(tx, id);
      if (order.status !== 'PLANNED') throw new ConflictException('Só uma ordem planejada pode ser editada.');
      const slots = slotsOf(data);
      await this.requireSlots(tx, slots, order);
      const payment = data.paymentMethodId === undefined ? order.paymentMethod : await this.paymentMethod(tx, data.paymentMethodId, order.paymentMethodId);
      const products = await tx.product.findMany({ where: { id: { in: ids } }, include: recipeProductInclude });
      const brands = await brandPicker(tx, products.filter(product => !order.items.some(row => row.productId === product.id)), data.colorBrands);
      const quantities = new Map(data.items.map(item => [item.productId, storedDecimal(item.quantity)]));
      const baseRows: PlanRow[] = data.items.flatMap(item => {
        const product = requireManufactured(products.find(row => row.id === item.productId));
        const current = order.items.find(row => row.productId === item.productId);
        if (!item.quantity.gt(0)) return [];
        if (!current?.planned.gt(0)) return recipeConsumption(product, item.quantity, brands.pick).map(row => ({ ...row, productId: product.id, originalInputId: null }));
        const ratio = item.quantity.div(current.planned);
        return current.consumption.map(row => ({
          productId: row.productId, inputId: row.inputId, originalInputId: row.originalInputId, colorInputId: row.colorInputId,
          planned: storedDecimal(row.planned.times(ratio).toDecimalPlaces(12)),
        }));
      });
      const splitRows = await this.applyColorSplits(tx, baseRows, data.colorSplits);
      const exactRows = splitRows.filter(row => !row.colorInputId);
      await requireExtras(tx, data.extraInputs, ids);
      const fromStock = new Map(data.items.map(item => [item.productId,
        item.fromStock === undefined ? order.items.find(row => row.productId === item.productId)?.fromStock ?? new Prisma.Decimal(0) : storedDecimal(item.fromStock)]));
      await this.requireStockPieces(tx, data.items.map(item => ({ ...item, fromStock: fromStock.get(item.productId)! })), products, id);
      const known = await tx.product.findMany({
        where: { id: { in: [...new Set([...splitRows.map(row => row.inputId), ...replacements.values(), ...data.extraInputs.map(row => row.inputId)])] } },
        include: { type: true, unit: true },
      });
      for (const [inputId, substituteId] of replacements) {
        const original = known.find(row => row.id === inputId);
        const substitute = known.find(row => row.id === substituteId);
        if (!original || !exactRows.some(row => row.inputId === inputId)) throw new BadRequestException('Insumo fora da ordem.');
        if (!substitute) throw new NotFoundException('Insumo substituto não encontrado.');
        if (!substitute.active || !substitute.type.isInput) throw new ConflictException(substitute.sku + ' não é um insumo ativo.');
        if (substitute.unit.familyId !== original.unit.familyId) throw new ConflictException(substitute.sku + ' não é da mesma família de medida de ' + original.sku + '.');
        if (quantities.has(substituteId)) throw new ConflictException(substitute.sku + ' é um produto desta ordem.');
      }
      const finalId = (inputId: string) => replacements.get(inputId) ?? inputId;
      const swapped = substituteInputs(exactRows, replacements);
      const typedTotals = new Map(data.inputs.map(row => [finalId(row.inputId), storedDecimal(row.planned)]));
      if (typedTotals.size !== data.inputs.length) throw new BadRequestException('Informe uma quantidade por insumo.');
      if ([...typedTotals.keys()].some(inputId => !swapped.some(row => row.inputId === inputId))) throw new BadRequestException('Insumo fora da ordem.');
      // Typed totals and swaps reach only exact inputs. A color changes through its brands.
      const salePrice = (item: typeof data.items[number]) => {
        const before = order.items.find(row => row.productId === item.productId);
        return item.salePrice === undefined ? before ? before.salePrice : products.find(row => row.id === item.productId)!.salePrice : item.salePrice && storedDecimal(item.salePrice);
      };
      const extraRows = allocateExtras(data.items.map(item => ({ productId: item.productId, planned: quantities.get(item.productId)!, salePrice: salePrice(item) })), data.extraInputs);
      const rows = mergeExtras([...setInputTotals(swapped, typedTotals), ...splitRows.filter(row => row.colorInputId)], extraRows);
      requireDistinctLines(rows, new Map(known.map(row => [row.id, row.sku])));
      const uses = new Map<string, InputUse>();
      for (const row of rows) {
        const input = known.find(line => line.id === row.inputId)!;
        uses.set(row.inputId, { unitExpense: input.lastPurchaseExpense, quantity: (uses.get(row.inputId)?.quantity ?? new Prisma.Decimal(0)).plus(row.planned) });
      }
      const typedExpenses = new Map(data.inputExpenses.map(row => [finalId(row.inputId), row.value && storedDecimal(row.value)]));
      if ([...typedExpenses.keys()].some(inputId => !uses.has(inputId))) throw new BadRequestException('Despesa de insumo fora da ordem.');
      const current = currentExpenses(order).filter(row => row.source === 'INPUT').map(row => ({ inputId: row.inputId!, value: row.value, edited: row.edited }));
      const inputExpenses = planExpenses(current, replacements, uses, typedExpenses).map(row => ({
        ...row, source: 'INPUT' as const, title: 'Despesas de compra · ' + known.find(line => line.id === row.inputId)!.sku,
      }));
      const manual = (data.manualExpenses ?? order.expenses.filter(row => row.source === 'MANUAL'))
        .map(row => ({ source: 'MANUAL' as const, title: row.title, value: storedDecimal(row.value), edited: true }));
      const items = data.items.map(item => {
        const before = order.items.find(row => row.productId === item.productId);
        const product = products.find(row => row.id === item.productId)!;
        return {
          productId: item.productId, planned: quantities.get(item.productId)!, fromStock: fromStock.get(item.productId)!,
          salePrice: salePrice(item),
          marginPercent: seeCosts && item.marginPercent !== undefined ? item.marginPercent : before ? before.marginPercent : product.marginPercent,
          consumption: { create: rows.filter(row => row.productId === item.productId).map(row => ({
            inputId: row.inputId, planned: row.planned, originalInputId: row.originalInputId, colorInputId: row.colorInputId,
          })) },
        };
      });
      await tx.productionConsumption.deleteMany({ where: { orderId: id } });
      await tx.productionItem.deleteMany({ where: { orderId: id } });
      await tx.productionExpense.deleteMany({ where: { orderId: id } });
      const updated = await tx.productionOrder.update({
        where: { id },
        data: {
          ...slotSummary(slots), slots: { deleteMany: {}, create: slotRows(plateContents(slots, plateProducts(data.items, products))) },
          notes: data.notes === undefined ? order.notes : data.notes || null,
          discountPercent: data.discountPercent ?? order.discountPercent, paymentMethodId: payment?.id ?? null,
          feePercent: data.feePercent === undefined ? order.feePercent : data.feePercent,
          items: { create: items }, expenses: { create: [...inputExpenses, ...manual] },
        },
        include: orderInclude,
      });
      await followOrder(tx, updated);
      auditChange(planValues(order), planValues(updated));
      return presentOrder(updated, seeCosts);
    });
  }

  /**
   * Replaces the brands of each typed color. A brand must fill that color today, and the color must already be in the order.
   */
  private async applyColorSplits(tx: Prisma.TransactionClient, rows: PlanRow[], splits: z.infer<typeof updateFields>['colorSplits']) {
    if (!splits.length) return rows;
    if (new Set(splits.map(split => split.colorInputId)).size !== splits.length) throw new BadRequestException('Informe cada cor apenas uma vez.');
    const stored = await tx.colorInput.findMany({ where: { id: { in: splits.map(split => split.colorInputId) } }, select: colorLabelSelect });
    const members = await colorMembersById(tx, stored);
    let result = rows;
    for (const split of splits) {
      const color = stored.find(row => row.id === split.colorInputId);
      if (!color || !rows.some(row => row.colorInputId === split.colorInputId)) throw new BadRequestException('Cor fora da ordem.');
      if (new Set(split.lines.map(line => line.inputId)).size !== split.lines.length) throw new BadRequestException('Inclua cada marca apenas uma vez por cor.');
      const brands: ColorMember[] = members.get(color.id) ?? [];
      if (split.lines.some(line => !brands.some(brand => brand.id === line.inputId))) {
        throw new ConflictException('Escolha marcas ativas de ' + colorLabel(color) + '.');
      }
      result = splitColor(result, color.id, split.lines.map(line => ({ inputId: line.inputId, planned: storedDecimal(line.planned) })));
    }
    return result;
  }

  /**
   * The pieces taken from stock must fit the free balance, and the order must still produce something: an order made only of
   * stock pieces would have no plate to print. On an edit, what this order already holds counts as free for it.
   */
  private async requireStockPieces(
    tx: Prisma.TransactionClient, items: { productId: string; quantity: Prisma.Decimal; fromStock?: Prisma.Decimal }[], products: { id: string; sku: string; quantity: Prisma.Decimal }[], orderId?: string,
  ) {
    if (!items.some(item => item.quantity.gt(0))) throw new BadRequestException('A ordem precisa de ao menos uma peça a produzir.');
    for (const item of items) {
      const amount = storedDecimal(item.fromStock ?? new Prisma.Decimal(0));
      const product = products.find(row => row.id === item.productId)!;
      if (!amount.gt(0) && !item.quantity.gt(0)) throw new BadRequestException('Informe a quantidade de ' + product.sku + '.');
      if (!amount.gt(0)) continue;
      const free = product.quantity.minus(await this.stock.reservedBalance(tx, product.id, orderId));
      if (free.lt(amount)) throw new ConflictException('O saldo livre de ' + product.sku + ' é ' + Prisma.Decimal.max(0, free).toFixed() + ', menos que as ' + amount.toFixed() + ' peças do estoque.');
    }
  }

  /** An inactive method leaves the lists, but an order that already uses it may keep it. */
  private async paymentMethod(tx: Prisma.TransactionClient, id: string | null | undefined, currentId: string | null = null) {
    if (!id) return null;
    const method = await tx.paymentMethod.findUnique({ where: { id } });
    if (!method) throw new NotFoundException('Forma de pagamento não encontrada.');
    if (!method.active && id !== currentId) throw new ConflictException('Escolha uma forma de pagamento ativa.');
    return method;
  }

  /**
   * Starting reserves the inputs, so two running prints never count on the same balance. The first plate reserves them all,
   * and each next plate only marks its own printer as busy.
   */
  start(id: string, data: z.infer<typeof startFields>, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.load(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'PRINTING') throw new ConflictException('Só uma ordem planejada ou em impressão pode iniciar uma placa.');
      const slot = data.position === undefined ? order.slots.find(row => !row.startedAt) : order.slots.find(row => row.position === data.position);
      if (!slot) throw new NotFoundException('Placa não encontrada.');
      if (slot.startedAt) throw new ConflictException('Esta placa já foi iniciada.');
      if (!slot.printer.active) throw new ConflictException('A impressora desta placa está inativa.');
      if (order.status === 'PLANNED') await this.requireInputs(tx, order);
      const startedAt = data.startedAt ?? new Date();
      const expectedEnd = new Date(startedAt.getTime() + slot.minutes * 60000);
      await tx.productionSlot.update({ where: { id: slot.id }, data: { startedAt, expectedEnd } });
      const plate = order.slots.length > 1 ? 'Placa ' + slot.position : null;
      auditChange(
        { ...(order.status === 'PLANNED' ? { 'Situação': statusNames.PLANNED } : {}), ...(plate ? { [plate]: 'Aguardando' } : {}) },
        { ...(order.status === 'PLANNED' ? { 'Situação': statusNames.PRINTING } : {}), ...(plate ? { [plate]: 'Imprimindo' } : {}) },
      );
      const ends = order.slots.map(row => row.id === slot.id ? expectedEnd : row.expectedEnd);
      const updated = await tx.productionOrder.update({
        where: { id },
        data: { status: 'PRINTING', startedAt: order.startedAt ?? startedAt, expectedEnd: new Date(Math.max(...ends.map(end => end.getTime()))) },
        include: orderInclude,
      });
      return presentOrder(updated, seeCosts);
    });
  }

  /**
   * Ending a plate counts its own losses and consumption: its inputs leave stock and its reservation, and its good pieces
   * enter stock at the plate's cost, held for the order. The last plate also ends the order with the sum of every plate.
   */
  finishSlot(id: string, position: number | null, data: Finish, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.load(tx, id);
      const energyRate = await this.energyRate(tx);
      const plate = plateClosing(order, position ?? lastOpenPlate(order), energyRate, data);
      const { slot, costing } = plate;
      const reason = 'Ordem de produção #' + order.number + (order.slots.length > 1 ? ' · placa ' + slot.position : '');
      for (const [inputId, amount] of plate.used) {
        if (!amount.gt(0)) continue;
        const product = await tx.product.findUniqueOrThrow({ where: { id: inputId } });
        await this.stock.record(tx, product, amount.neg(), 'PRODUCTION_OUT', userId, reason, product.currentCost, undefined, id);
      }
      for (const row of costing.rows) {
        await tx.productionConsumption.update({
          where: { orderId_productId_inputId: { orderId: id, productId: row.productId, inputId: row.inputId } }, data: { released: { increment: row.planned } },
        });
      }
      await tx.productionSlotInput.createMany({ data: costing.rows.map(row => ({
        slotId: slot.id, productId: row.productId, inputId: row.inputId, planned: row.planned, used: row.used, unitCost: row.unitCost,
      })) });
      await tx.productionSlot.update({
        where: { id: slot.id }, data: { finishedAt: data.finishedAt, printMinutes: plate.printMinutes, machineCost: plate.machineCost, absorbLoss: data.absorbLoss },
      });
      for (const item of costing.items) {
        await tx.productionSlotItem.update({
          where: { slotId_productId: { slotId: slot.id, productId: item.productId } },
          data: { lost: item.lost, unitCost: item.unitCost, totalCost: item.totalCost, lossCost: item.lossCost, expenseCost: item.expenseCost },
        });
        if (!item.good.gt(0)) continue;
        const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        await this.stock.record(tx, product, item.good, 'PRODUCTION_IN', userId, reason, item.unitCost, undefined, id);
      }
      const name = order.slots.length > 1 ? 'Placa ' + slot.position : 'Impressão';
      const ended = {
        [name]: 'Terminada', 'Tempo (min)': plate.printMinutes, 'Custo da placa': costing.totalCost.toFixed(),
        'Peças boas': costing.items.map(item => skuOf(order, item.productId) + ' × ' + item.good.toFixed()).sort(),
        'Peças perdidas': costing.items.filter(item => item.lost.gt(0)).map(item => skuOf(order, item.productId) + ' × ' + item.lost.toFixed()).sort(),
        Consumo: [...plate.used].map(([inputId, amount]) => skuOf(order, inputId) + ' × ' + amount.toFixed()).sort(),
        'Perda nas peças boas': data.absorbLoss ? 'Sim' : 'Não',
      };
      if (!plate.last) {
        auditChange({ [name]: 'Imprimindo' }, ended);
        return presentOrder(await tx.productionOrder.findUniqueOrThrow({ where: { id }, include: orderInclude }), seeCosts);
      }
      return this.conclude(tx, order, plate, data, userId, seeCosts, ended);
    });
  }

  /** The last plate ended: the order freezes the sum of its plates, its sale and its expenses. */
  private async conclude(tx: Prisma.TransactionClient, order: LoadedOrder, plate: PlateClosing, data: Finish, userId: string, seeCosts: boolean, ended: Record<string, unknown>) {
    const id = order.id;
    requireSaleShipment(order, data);
    const total = orderClosing(order, plate);
    for (const line of total.lines) {
      await tx.productionConsumption.update({
        where: { orderId_productId_inputId: { orderId: id, productId: line.productId, inputId: line.inputId } }, data: { used: line.used, unitCost: line.unitCost },
      });
    }
    const used = new Map<string, Prisma.Decimal>();
    for (const line of total.lines) used.set(line.inputId, (used.get(line.inputId) ?? new Prisma.Decimal(0)).plus(line.used));
    for (const row of resolveExpenses(order.expenses, inputUses(order, used))) {
      await tx.productionExpense.update({ where: { id: row.id }, data: { value: storedDecimal(row.value) } });
    }
    for (const item of total.items) {
      await tx.productionItem.update({
        where: { orderId_productId: { orderId: id, productId: item.productId } },
        data: { good: item.good, lost: item.lost, unitCost: item.unitCost, totalCost: item.totalCost, lossCost: item.lossCost, expenseCost: item.expenseCost },
      });
      // The pieces taken from stock leave with the produced ones, and their average is frozen for the sale result.
      const line = order.items.find(row => row.productId === item.productId)!;
      const leaving = soldPieces(item.good, line);
      const stocked = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
      if (line.fromStock.gt(0)) {
        await tx.productionItem.update({ where: { orderId_productId: { orderId: id, productId: item.productId } }, data: { stockUnitCost: stocked.currentCost } });
      }
      if (!data.shipOut || !leaving.gt(0)) continue;
      await this.stock.record(tx, stocked, leaving.neg(), 'OUT', userId, 'Encomenda · ordem de produção #' + order.number, stocked.currentCost, undefined, id);
    }
    const feePercent = orderFee(order);
    // Only good pieces and the ones from stock can be sold, so a loss lowers the sale of the order.
    const sale = order.sale ? null : orderSale(total.items.map(item => {
      const line = order.items.find(row => row.productId === item.productId)!;
      return { quantity: soldPieces(item.good, line), salePrice: line.salePrice };
    }), order.discountPercent, feePercent);
    auditChange({ 'Situação': statusNames.PRINTING }, {
      ...ended, 'Situação': statusNames.DONE, 'Custo total': total.totalCost.toFixed(), Despesas: total.expenseCost.toFixed(), 'Custo da perda': total.lossCost.toFixed(),
      'Saída direta': data.shipOut ? 'Sim' : 'Não',
      'Venda bruta': sale?.gross.toFixed() ?? null, 'Desconto (%)': order.discountPercent.toFixed(), 'Forma de pagamento': order.paymentMethod?.name ?? null,
      'Taxa (%)': feePercent.toFixed(), 'Venda líquida': sale?.net.toFixed() ?? null,
    });
    const updated = await tx.productionOrder.update({
      where: { id },
      data: {
        status: 'DONE', finishedAt: data.finishedAt, printMinutes: total.printMinutes, absorbLoss: total.absorbLoss, machineCost: total.machineCost,
        energyRate: await this.energyRate(tx), powerWatts: order.printer.powerWatts, hourlyCost: order.printer.hourlyCost,
        totalCost: total.totalCost, lossCost: total.lossCost, expenseCost: total.expenseCost,
        // The sale is frozen with the cost, so a later change in the method or the fee never rewrites this order.
        feePercent, paymentName: order.paymentMethod?.name ?? null, saleGross: sale?.gross ?? null, saleDiscount: sale?.discount ?? null,
        saleTotal: sale?.total ?? null, saleFee: sale?.fee ?? null, saleNet: sale?.net ?? null,
      },
      include: orderInclude,
    });
    await settleSale(tx, this.stock, id, userId);
    return presentOrder(updated, seeCosts);
  }

  /** Lost pieces return to a plate, and the inputs they need are reserved now, or nothing changes. */
  replace(id: string, data: z.infer<typeof replaceFields>, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.load(tx, id);
      const quantity = storedDecimal(data.quantity);
      const added = replacement(order, data.productId, quantity);
      for (const row of added) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: row.inputId } });
        const free = product.quantity.minus(await this.stock.reservedBalance(tx, product.id));
        if (!product.active) throw new ConflictException('O insumo ' + product.sku + ' está inativo.');
        if (free.lt(row.amount)) throw new ConflictException('Saldo insuficiente de ' + product.sku + ' para repor: faltam ' + row.amount.minus(free).toFixed() + '.');
        await tx.productionConsumption.update({
          where: { orderId_productId_inputId: { orderId: id, productId: data.productId, inputId: row.inputId } }, data: { planned: { increment: row.amount } },
        });
      }
      let position = data.position;
      if (position !== undefined) {
        const slot = order.slots.find(row => row.position === position);
        if (!slot || slot.startedAt) throw new ConflictException('Escolha uma placa que ainda não começou.');
        await tx.productionSlotItem.upsert({
          where: { slotId_productId: { slotId: slot.id, productId: data.productId } },
          create: { slotId: slot.id, productId: data.productId, quantity }, update: { quantity: { increment: quantity } },
        });
      } else {
        const plan = data.slot!;
        const printer = await tx.printer.findUnique({ where: { id: plan.printerId } });
        if (!printer?.active) throw new ConflictException('Escolha uma impressora ativa.');
        requireApartSlots([...order.slots.filter(row => !row.finishedAt), plan]);
        await this.requireFreeSlot(tx, plan.printerId, plan.plannedStart, plan.minutes, id);
        position = Math.max(...order.slots.map(row => row.position)) + 1;
        if (position > 20) throw new ConflictException('A ordem já tem o máximo de 20 placas.');
        const [row] = slotRows([{ ...plan, items: [{ productId: data.productId, quantity }] }]);
        const expectedEnd = row.expectedEnd;
        await tx.productionSlot.create({ data: { ...row, position, orderId: id } });
        await tx.productionOrder.update({
          where: { id }, data: { estimatedMinutes: { increment: plan.minutes }, expectedEnd: expectedEnd > order.expectedEnd ? expectedEnd : order.expectedEnd },
        });
      }
      const sku = order.items.find(item => item.productId === data.productId)!.product.sku;
      auditChange(null, {
        'Reposição': sku + ' × ' + quantity.toFixed(), Placa: position, ...(data.slot ? { 'Nova placa': true } : {}),
        'Insumos reservados': added.map(row => row.sku + ' × ' + row.amount.toFixed()).sort(),
      });
      return presentOrder(await tx.productionOrder.findUniqueOrThrow({ where: { id }, include: orderInclude }), seeCosts);
    });
  }

  private async requireInputs(tx: Prisma.TransactionClient, order: LoadedOrder) {
    for (const input of orderInputs(order)) {
      const product = await tx.product.findUniqueOrThrow({ where: { id: input.inputId } });
      const free = product.quantity.minus(await this.stock.reservedBalance(tx, product.id));
      if (!product.active) throw new ConflictException('O insumo ' + product.sku + ' está inativo.');
      if (free.lt(input.planned)) {
        throw new ConflictException('Saldo insuficiente de ' + product.sku + ': faltam ' + input.planned.minus(free).toFixed() + ' ' + input.symbol + '.');
      }
    }
  }

  /** An operator without stock:view still reviews pieces and time before ending a plate, just without the values. */
  async preview(id: string, position: number | null, data: Finish, seeCosts: boolean) {
    const order = await this.load(this.db, id);
    const plate = plateClosing(order, position ?? lastOpenPlate(order), await this.energyRate(this.db), data);
    const total = plate.last ? orderClosing(order, plate) : null;
    const named = (productId: string) => {
      const product = order.items.find(row => row.productId === productId)!.product;
      return { sku: product.sku, name: product.name, symbol: symbolOf(product) };
    };
    const feePercent = orderFee(order);
    if (total) requireSaleShipment(order, data);
    const sale = total && !order.sale && orderSale(total.items.map(item => {
      const line = order.items.find(row => row.productId === item.productId)!;
      return { quantity: soldPieces(item.good, line), salePrice: line.salePrice };
    }), order.discountPercent, feePercent);
    const priced = sale && { ...sale, feePercent, paymentName: order.paymentMethod?.name ?? null };
    const pieces = (items: { productId: string; planned: Prisma.Decimal; good: Prisma.Decimal; lost: Prisma.Decimal }[]) =>
      items.map(item => ({ productId: item.productId, planned: item.planned, good: item.good, lost: item.lost, ...named(item.productId) }));
    if (!seeCosts) {
      return {
        position: plate.slot.position, last: plate.last, printMinutes: plate.printMinutes, items: pieces(plate.costing.items), sale: priced,
        order: total && { printMinutes: total.printMinutes, items: pieces(total.items) },
      };
    }
    return {
      position: plate.slot.position, last: plate.last, printMinutes: plate.printMinutes, machineCost: plate.machineCost, expenseCost: plate.costing.expenseCost,
      totalCost: plate.costing.totalCost, lossCost: plate.costing.lossCost, partialCost: plate.costing.partialCost,
      items: plate.costing.items.map(item => ({ ...item, ...named(item.productId) })),
      order: total && {
        printMinutes: total.printMinutes, machineCost: total.machineCost, expenseCost: total.expenseCost, totalCost: total.totalCost, lossCost: total.lossCost,
        items: total.items.map(item => ({ ...item, ...named(item.productId) })),
      },
      sale: priced && { ...priced, ...saleResult(priced, total!.totalCost.plus(stockPiecesCost(order))) },
    };
  }

  private async consume(tx: Prisma.TransactionClient, order: LoadedOrder, used: Map<string, Prisma.Decimal>, userId: string) {
    for (const input of orderInputs(order)) {
      const amount = used.get(input.inputId);
      if (!amount?.gt(0)) continue;
      const product = await tx.product.findUniqueOrThrow({ where: { id: input.inputId } });
      await this.stock.record(tx, product, amount.neg(), 'PRODUCTION_OUT', userId, 'Ordem de produção #' + order.number, product.currentCost, undefined, order.id);
    }
  }

  /**
   * A canceled print only takes from stock what its open plates really used; the rest of the reservation is released.
   * Pieces of plates already ended stay in stock at the cost they entered, and are free once the order no longer holds them.
   */
  cancel(id: string, data: z.infer<typeof cancelFields>, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.load(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'PRINTING') throw new ConflictException('Esta ordem já foi encerrada.');
      if (order.sale?.status === 'DONE') throw new ConflictException('A venda #' + order.sale.number + ' já foi concluída e espera estas peças. Cancele antes a venda.');
      const inputs = orderInputs(order);
      if (data.inputs.some(row => !inputs.some(input => input.inputId === row.inputId))) throw new BadRequestException('Insumo fora da ordem.');
      if (order.status === 'PLANNED' && data.inputs.some(row => row.used.gt(0))) throw new BadRequestException('Uma ordem planejada ainda não consumiu insumos.');
      const used = new Map(inputs.map(input => [
        input.inputId, storedDecimal(data.inputs.find(row => row.inputId === input.inputId)?.used ?? new Prisma.Decimal(0)),
      ]));
      await this.consume(tx, order, used, userId);
      const zero = new Prisma.Decimal(0);
      const ended = order.slots.flatMap(slot => slot.finishedAt ? slot.inputs : []);
      const costs = [];
      for (const input of inputs) {
        const rows = order.items.flatMap(item => item.consumption).filter(row => row.inputId === input.inputId);
        // The typed use belongs to the open plates, so it is shared by what each line still held.
        const held = rows.map(row => row.planned.minus(row.released));
        const typed = used.get(input.inputId)!;
        const shares = typed.gt(0) ? allocate(typed, held.some(value => value.gt(0)) ? held : rows.map(row => row.planned)) : rows.map(() => zero);
        for (const [index, row] of rows.entries()) {
          const before = ended.filter(line => line.productId === row.productId && line.inputId === row.inputId);
          const amount = sumValues([...before.map(line => line.used), shares[index]]);
          const paid = sumValues([...before.map(line => line.used.times(line.unitCost ?? 0)), shares[index].times(row.input.currentCost ?? 0)]);
          costs.push(shares[index].times(row.input.currentCost ?? 0));
          await tx.productionConsumption.update({
            where: { orderId_productId_inputId: { orderId: id, productId: row.productId, inputId: row.inputId } },
            data: { used: amount, unitCost: amount.gt(0) ? paid.div(amount).toDecimalPlaces(12) : row.input.currentCost },
          });
        }
      }
      const wasted = sumValues(costs).toDecimalPlaces(12);
      const pieces = endedItems(order);
      for (const item of pieces) {
        await tx.productionItem.update({
          where: { orderId_productId: { orderId: id, productId: item.productId } },
          data: { good: item.good, lost: item.lost, unitCost: item.unitCost, totalCost: item.totalCost, lossCost: item.lossCost, expenseCost: item.expenseCost },
        });
      }
      const lossCost = sumValues([wasted, ...pieces.map(item => item.lossCost)]).toDecimalPlaces(12);
      const totalCost = sumValues([wasted, ...pieces.map(item => item.totalCost)]).toDecimalPlaces(12);
      auditChange({ 'Situação': statusNames[order.status] }, {
        'Situação': statusNames.CANCELED, 'Custo da perda': lossCost.toFixed(),
        ...(pieces.length ? { 'Peças liberadas no estoque': pieces.filter(item => item.good.gt(0)).map(item => skuOf(order, item.productId) + ' × ' + item.good.toFixed()).sort() } : {}),
      });
      const updated = await tx.productionOrder.update({
        where: { id }, data: { status: 'CANCELED', finishedAt: new Date(), totalCost, lossCost }, include: orderInclude,
      });
      await settleSale(tx, this.stock, id, userId);
      return presentOrder(updated, seeCosts);
    });
  }
}

const seesCosts = (request: Authenticated) => canAccess(request.identity.permissions, 'stock:view');

@Controller('production/orders')
export class ProductionOrderController {
  constructor(@Inject(ProductionOrderService) private orders: ProductionOrderService) {}

  @Require('production:view')
  @Get()
  overview(@Req() request: Authenticated, @Query() query: unknown) { return this.orders.overview(parse(orderListFields, query), seesCosts(request)); }

  @Require('production:view')
  @Get('schedule')
  schedule(@Query() query: unknown) { return this.orders.schedule(parse(scheduleQuery, query)); }

  /** Bringing quotes approves them, which also needs quotes:operate. */
  @Require('production:operate')
  @Audit('Criar ordem de produção')
  @Post()
  create(@Req() request: Authenticated, @Body() body: unknown) {
    const data = parse(createFields, body);
    if (data.quoteIds.length && !canAccess(request.identity.permissions, 'quotes:operate')) throw new ForbiddenException('Sem permissão para aprovar orçamentos.');
    return this.orders.create(data, request.identity.id, seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Editar ordem de produção')
  @Patch(':id')
  update(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.orders.update(parse(idField, id), parse(updateFields, body), seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Iniciar ordem de produção')
  @Post(':id/start')
  @HttpCode(200)
  start(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.orders.start(parse(idField, id), parse(startFields, body), seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Terminar placa da ordem de produção')
  @Post(':id/slots/:position/finish')
  @HttpCode(200)
  finishSlot(@Req() request: Authenticated, @Param('id') id: string, @Param('position') position: string, @Body() body: unknown) {
    return this.orders.finishSlot(parse(idField, id), parse(positionField, position), parse(finishFields, body), request.identity.id, seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Repor peças da ordem de produção')
  @Post(':id/replace')
  @HttpCode(200)
  replace(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.orders.replace(parse(idField, id), parse(replaceFields, body), seesCosts(request));
  }

  @Require('production:operate')
  @Audit(false)
  @Post(':id/slots/:position/preview')
  @HttpCode(200)
  previewSlot(@Req() request: Authenticated, @Param('id') id: string, @Param('position') position: string, @Body() body: unknown) {
    return this.orders.preview(parse(idField, id), parse(positionField, position), parse(finishFields, body), seesCosts(request));
  }

  @Require('production:operate')
  @Audit(false)
  @Post(':id/preview')
  @HttpCode(200)
  preview(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.orders.preview(parse(idField, id), null, parse(finishFields, body), seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Concluir ordem de produção')
  @Post(':id/finish')
  @HttpCode(200)
  finish(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.orders.finishSlot(parse(idField, id), null, parse(finishFields, body), request.identity.id, seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Cancelar ordem de produção')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.orders.cancel(parse(idField, id), parse(cancelFields, body), request.identity.id, seesCosts(request));
  }
}
