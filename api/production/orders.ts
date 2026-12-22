import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Inject, Injectable, NotFoundException, Param, Patch, Post, Query, Req,
} from '@nestjs/common';
import { LostDisposition, Prisma, ProductionStatus } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { canAccess } from '../access/security';
import { Audit, auditChange, auditContext } from '../audit/recorder';
import { marginField, productInclude } from '../catalog/catalog';
import { optionalText } from '../registrations/company';
import { Database, dayRange, idField, listFilter, nonnegative, parse, positive, serial, sortField, storedDecimal, symbolOf } from '../shared';
import { resolveCustomer } from '../customers/resolve';
import { orderHolds } from '../stock/reservations';
import { allocate, printerHourCost, productionBudget, salePricing, sumValues } from '../stock/cost';
import { StockService } from '../stock/stock';
import { InputUse, resolveExpenses, suggestedExpense } from './expenses';
import { extraInputsField, mergeExtras, productionPart, requireExtras, stockExpenses } from './extras';
import { approveIntoOrder } from '../quotes/import';
import { followOrder, settleSale } from '../sales/delivery';
import { matchingProductIds, orderSearch } from './order-search';
import { ColorKey, colorLabel, colorLabelSelect } from '../catalog/colors';
import { brandPicker, ColorBrand, colorBrandsField, colorChoices, colorChoiceSelect, productColors } from './brands';
import { PlanRow, planExpenses } from './plan';
import { chargedValue, orderSale, saleFields, saleResult } from './sale';
import { busyWithin, findClash, Period, ScheduledOrder } from './schedule';
import {
  orderSlotsField, PlateItem, PlatePlan, plateContents, possibleSlotClashes, requireApartSlots, requirePlateConsumption, requirePlateInputs, slotAsOrder, slotRows,
  slotScheduleFields, slotsMachineCost, slotSummary, slotValues, withLoss, withRecipeConsumption,
} from './slots';
import { endedItems, goodPieces, plateShares, stockShares } from './plates';

/** The products a plate may print, with the quantity the plates must add up to. */
const plateProducts = (items: { productId: string; quantity: Prisma.Decimal }[], products: { id: string; sku: string }[]) =>
  items.map(item => ({ productId: item.productId, quantity: item.quantity, sku: products.find(product => product.id === item.productId)?.sku ?? item.productId }));

const zero = new Prisma.Decimal(0);
const dateField = z.iso.datetime().transform(value => new Date(value));
export const minutesField = z.number().int().positive().max(1000000);
const expenseTitle = z.string().trim().min(1, 'Informe o título da despesa').max(120);
/**
 * A charged expense, such as a freight passed on, is also billed to the customer in the order's own sale. An expense of one
 * product falls only on that product's pieces; without a product it is shared by every produced piece.
 */
export const manualExpenses = z.array(z.object({
  title: expenseTitle, value: nonnegative, charged: z.boolean().default(false), productId: idField.nullable().default(null),
})).max(50);

/** An expense tied to a product must be one of the document's products. */
export function requireExpenseProducts(expenses: { productId?: string | null }[], productIds: string[]) {
  if (expenses.some(row => row.productId && !productIds.includes(row.productId))) throw new BadRequestException('A despesa é de um produto fora da ordem.');
}

/** How an expense reads in the audit: its title, the product's SKU when it is that product's, its value and whether the customer pays it. */
export const expenseText = (row: { title: string; value: Prisma.Decimal; charged?: boolean; productId?: string | null }, skuOf: (productId: string) => string) =>
  row.title + (row.productId ? ' (' + skuOf(row.productId) + ')' : '') + ': ' + row.value.toFixed() + (row.charged ? ' (cobrada do cliente)' : '');
/**
 * The customer is optional: a registered one, a walk-in one typed by hand, or none. The order keeps a copy of the name and
 * contact. A contact left out comes from the register, and null clears it.
 */
export const orderCustomerFields = {
  customerId: idField.nullable().default(null), customerName: optionalText(160), customerContact: z.string().trim().max(160).nullable().optional(),
};
const orderFields = {
  /** Each plate with its printer, time, lost material, pieces and consumption. A product with nothing typed takes its recipe. A plate without a start is pending. */
  slots: orderSlotsField,
  notes: z.string().trim().max(500).optional(),
  ...saleFields, ...orderCustomerFields,
  /** `quantity` is what the order produces, and `fromStock` the pieces it takes from stock on top of it. `extras` leave stock with the product. */
  items: z.array(z.object({
    productId: idField, quantity: nonnegative, fromStock: nonnegative.optional(), salePrice: positive.nullable().optional(), marginPercent: marginField.nullable().optional(),
    extras: extraInputsField,
  })).min(1).max(50),
  /** The brand of each color typed on the plates without one. A color left out gets its brands from the free balance. */
  colorBrands: colorBrandsField.default([]),
};
/** `quoteIds` are the quotes the order came from: creating it approves them. */
const createFields = z.object({
  ...orderFields, manualExpenses: manualExpenses.default([]),
  quoteIds: z.array(idField).max(20).refine(ids => new Set(ids).size === ids.length, 'Escolha cada orçamento uma vez').default([]),
});
export type OrderCreate = z.infer<typeof createFields>;
/** A blank field of the form simply is not sent, so what was not touched stays. */
export const updateFields = z.object({
  ...orderFields,
  manualExpenses: manualExpenses.optional(),
  inputExpenses: z.array(z.object({ inputId: idField, value: nonnegative.nullable() })).max(200).default([]),
});
const cancelFields = z.object({ inputs: z.array(z.object({ inputId: idField, used: nonnegative })).max(200).default([]) });

export const orderInclude = {
  printer: true, paymentMethod: true, user: { select: { name: true } },
  slots: {
    orderBy: { position: 'asc' },
    include: {
      printer: true, inputs: true, replaces: { select: { position: true } },
      items: { orderBy: { productId: 'asc' }, include: { product: { select: { sku: true } }, reuseProduct: { select: { sku: true, name: true } } } },
    },
  },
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
type LoadedSlot = LoadedOrder['slots'][number];
export const statusNames = { PLANNED: 'Planejada', PRINTING: 'Em impressão', DONE: 'Concluída', CANCELED: 'Cancelada' } as const;
/** A plate's own progress: pending until scheduled, then printing and done. */
export const plateStatus = (slot: Pick<LoadedSlot, 'plannedStart' | 'startedAt' | 'finishedAt'>) =>
  slot.finishedAt ? 'DONE' as const : slot.startedAt ? 'PRINTING' as const : slot.plannedStart ? 'SCHEDULED' as const : 'PENDING' as const;
export const plateStatusNames = { PENDING: 'Pendente', SCHEDULED: 'Agendada', PRINTING: 'Em impressão', DONE: 'Concluída' } as const;
export const dispositionNames: Record<LostDisposition, string> = { DISCARD: 'descarte', REUSE: 'reaproveitamento' };

/** What a printing order holds of each input: its running plates and its extras. Pending plates hold nothing. */
export const heldInputs = (order: LoadedOrder, started: (slot: LoadedSlot) => boolean = slot => slot.startedAt !== null) => order.status === 'PLANNED' || order.status === 'PRINTING'
  ? orderHolds(order.items.flatMap(item => item.consumption),
    order.slots.filter(slot => !slot.finishedAt).map(slot => ({ started: started(slot), lossPercent: slot.lossPercent, inputs: slot.inputs })))
  : new Map<string, Prisma.Decimal>();

/** One line per input, with the exact sums the panel shows. */
export function orderInputs(order: LoadedOrder) {
  const inputs = new Map<string, {
    inputId: string; sku: string; name: string; brand: string | null; symbol: string; familyId: string; planned: Prisma.Decimal; used: Prisma.Decimal | null;
    /** What the order holds in stock right now: its running plates and its extras, while it prints. */
    held: Prisma.Decimal;
    parts: { productId: string; planned: Prisma.Decimal; colorInputId: string | null }[]; replaces: string[];
    colors: (ColorKey & { id: string; label: string })[];
  }>();
  const held = order.status === 'PRINTING' ? heldInputs(order) : new Map<string, Prisma.Decimal>();
  for (const row of order.items.flatMap(item => item.consumption)) {
    const line = inputs.get(row.inputId) ?? {
      inputId: row.inputId, sku: row.input.sku, name: row.input.name, brand: row.input.brand?.name ?? null, symbol: symbolOf(row.input), familyId: row.input.unit.familyId,
      planned: new Prisma.Decimal(0), used: null, held: new Prisma.Decimal(0), parts: [], replaces: [], colors: [],
    };
    line.planned = line.planned.plus(row.planned);
    line.held = held.get(row.inputId) ?? new Prisma.Decimal(0);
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

export const orderFee = (order: LoadedOrder) => order.feePercent ?? order.paymentMethod?.feePercent ?? new Prisma.Decimal(0);

/**
 * What the pieces from stock cost the sale: the average frozen at the end, or, while the order is open, today's average plus
 * their share of the product's extras. They were not produced, so they stay out of the production cost and the average.
 */
export const stockPiecesCost = (order: LoadedOrder) => order.status === 'DONE'
  ? sumValues(order.items.filter(item => item.fromStock.gt(0)).map(item => item.fromStock.times(item.stockUnitCost ?? 0))).toDecimalPlaces(12)
  : sumValues([
    ...order.items.filter(item => item.fromStock.gt(0)).map(item => item.fromStock.times(item.product.currentCost ?? 0)),
    ...stockShares(order).map(row => row.quantity.times(row.unitCost ?? 0)),
    ...stockExpenses(order.expenses, order.items).values(),
  ]).toDecimalPlaces(12);

/** A linked sale, even a canceled one, takes the revenue out of the order, so its pieces only leave through a sale. */
export function requireSaleShipment(order: LoadedOrder, data: { shipOut: boolean }) {
  if (data.shipOut && order.sale) throw new BadRequestException('As peças desta ordem saem do estoque pelo módulo de Vendas. Conclua a ordem sem a saída direta.');
}

/** Sale of an order: live until it finishes, then the frozen values. Profit and margin reveal the cost, so they need stock:view. */
function presentSale(order: LoadedOrder, seeCosts: boolean, production: Prisma.Decimal | null) {
  const cost = production && production.plus(stockPiecesCost(order));
  const charges = chargedValue(order.expenses);
  const live = () => orderSale(order.items.map(item => ({ quantity: item.planned.plus(item.fromStock), salePrice: item.salePrice })), order.discountPercent, orderFee(order), charges);
  const frozen = () => order.saleGross === null ? null : {
    gross: order.saleGross, discount: order.saleDiscount!, charges, total: order.saleTotal!, fee: order.saleFee!, net: order.saleNet!,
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

/** The color a plate's input fills, from the order line it belongs to. */
const colorOf = (order: LoadedOrder, productId: string, inputId: string) =>
  order.items.find(item => item.productId === productId)?.consumption.find(row => row.inputId === inputId)?.colorInputId ?? null;

/** Each product's progress: the approved pieces of the ended plates and the pieces still on open plates. */
const itemProgress = (order: LoadedOrder, productId: string) => ({
  approved: sumValues(order.slots.filter(slot => slot.finishedAt).flatMap(slot => slot.items.filter(item => item.productId === productId && item.lost !== null).map(goodPieces))),
  waiting: sumValues(order.slots.filter(slot => !slot.finishedAt).flatMap(slot => slot.items.filter(item => item.productId === productId).map(item => item.quantity))),
});

/** What a product consumes outside its plates: the part of each exact line no plate typed. */
const itemExtras = (order: LoadedOrder, item: LoadedOrder['items'][number]) => item.consumption.flatMap(row => {
  if (row.colorInputId) return [];
  const onPlates = sumValues(order.slots.flatMap(slot => slot.inputs.filter(input => input.productId === row.productId && input.inputId === row.inputId)
    .map(input => withLoss(input.planned, slot.lossPercent))));
  const extra = row.planned.minus(onPlates);
  return extra.gt(0) ? [{ inputId: row.inputId, sku: row.input.sku, name: row.input.name, symbol: symbolOf(row.input), quantity: extra }] : [];
});

/** Fields are listed one by one, so a new cost column stays private until it is added to the stock:view block. */
export function presentOrder(order: LoadedOrder, seeCosts: boolean, estimatedCost: Prisma.Decimal | null = null) {
  const open = order.status === 'PRINTING' || order.status === 'PLANNED';
  return {
    id: order.id, number: order.number, revision: order.revision, status: order.status, printerId: order.printerId, userId: order.userId, user: order.user, notes: order.notes,
    customerId: order.customerId ?? null, customerName: order.customerName ?? null, customerContact: order.customerContact ?? null,
    createdAt: order.createdAt, plannedStart: order.plannedStart, estimatedMinutes: order.estimatedMinutes, expectedEnd: order.expectedEnd,
    startedAt: order.startedAt, finishedAt: order.finishedAt, printMinutes: order.printMinutes, absorbLoss: order.absorbLoss,
    printer: { id: order.printer.id, name: order.printer.name }, inputs: orderInputs(order),
    slots: order.slots.map(slot => ({
      position: slot.position, status: plateStatus(slot), printer: { id: slot.printer.id, name: slot.printer.name }, plannedStart: slot.plannedStart, minutes: slot.minutes,
      expectedEnd: slot.expectedEnd, startedAt: slot.startedAt, finishedAt: slot.finishedAt, printMinutes: slot.printMinutes,
      absorbLoss: slot.absorbLoss, lossPercent: slot.lossPercent ?? zero, replaces: slot.replaces?.position ?? null,
      items: slot.items.map(item => ({
        productId: item.productId, quantity: item.quantity, produced: item.produced ?? null, lost: item.lost,
        approved: item.lost === null ? null : goodPieces(item), disposition: item.lostDisposition ?? null,
        reuseProduct: item.reuseProductId && item.reuseProduct ? { id: item.reuseProductId, sku: item.reuseProduct.sku, name: item.reuseProduct.name } : null,
        ...(seeCosts ? { unitCost: item.unitCost, totalCost: item.totalCost, lossCost: item.lossCost } : {}),
      })),
      // An open plate shows what was typed for it and what it takes with its losses. An ended one shows what it used.
      inputs: slot.finishedAt
        ? slot.inputs.map(row => ({ productId: row.productId, inputId: row.inputId, colorInputId: colorOf(order, row.productId, row.inputId), quantity: null, planned: row.planned, used: row.used }))
        : open ? slot.inputs.map(row => ({
          productId: row.productId, inputId: row.inputId, colorInputId: colorOf(order, row.productId, row.inputId),
          quantity: row.planned, planned: withLoss(row.planned, slot.lossPercent ?? zero), used: null,
        })) : [],
      // What ending it takes, the rest of a product's plan included when it is the product's last plate. The finish form starts from it.
      shares: order.status === 'PRINTING' && slot.startedAt && !slot.finishedAt
        ? plateShares(order, slot).map(row => ({ productId: row.productId, inputId: row.inputId, planned: row.planned })) : [],
      ...(seeCosts ? { machineCost: slot.machineCost } : {}),
    })),
    sale: presentSale(order, seeCosts, estimatedCost ?? order.totalCost),
    linkedSale: order.sale && { id: order.sale.id, number: order.sale.number, status: order.sale.status },
    expenses: currentExpenses(order).filter(row => row.source === 'MANUAL' || row.edited || row.value.gt(0)).map(row => ({
      id: row.id, source: row.source, inputId: row.inputId, title: row.title, value: row.value, edited: row.edited, suggested: row.suggested, charged: row.charged,
      productId: row.productId, sku: row.productId ? order.items.find(item => item.productId === row.productId)?.product.sku ?? null : null,
    })),
    items: order.items.map(item => ({
      orderId: item.orderId, productId: item.productId, planned: item.planned, fromStock: item.fromStock, good: item.good, lost: item.lost,
      sku: item.product.sku, name: item.product.name, symbol: symbolOf(item.product), salePrice: item.salePrice, ...itemProgress(order, item.productId),
      // An order may end short when the person dismissed a reprint: what is missing waits for a complementary production.
      short: order.status === 'DONE' && item.good !== null ? Prisma.Decimal.max(0, item.planned.minus(item.good)) : new Prisma.Decimal(0),
      extras: order.status === 'PLANNED' ? itemExtras(order, item) : [],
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

/** The planned consumption of the produced pieces: the stock pieces' share of the extras stays with them, out of the plates. */
const costingRows = (order: LoadedOrder) => {
  const stock = stockShares(order);
  return order.items.flatMap(item => item.consumption.map(row => ({
    productId: row.productId, inputId: row.inputId, familyId: row.input.unit.familyId, unitCost: row.input.currentCost,
    planned: row.planned.minus(stock.find(line => line.productId === row.productId && line.inputId === row.inputId)?.quantity ?? 0),
  })));
};

/** Live estimate of a planned order. Only totals leave the API, never the average cost of each input. */
function orderBudget(order: LoadedOrder, energyRate: Prisma.Decimal) {
  if (order.status !== 'PLANNED') return null;
  const budget = productionBudget({
    items: order.items.map(item => ({ productId: item.productId, planned: item.planned })), rows: costingRows(order),
    minutes: order.estimatedMinutes, hourCost: printerHourCost(order.printer.powerWatts, energyRate, order.printer.hourlyCost),
    machineCost: slotsMachineCost(order.slots, energyRate),
    // A product's own expense falls on its produced pieces only by their part; the stock pieces keep the rest.
    expenses: currentExpenses(order).map(row => {
      const item = row.productId ? order.items.find(line => line.productId === row.productId) : undefined;
      return { inputId: row.inputId, productId: row.productId, value: item ? productionPart(row.value, item) : row.value };
    }),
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
export function lastOpenPlate(order: LoadedOrder) {
  if (order.status !== 'PRINTING') throw new ConflictException('Só uma ordem em impressão pode ser concluída.');
  const open = order.slots.filter(slot => !slot.finishedAt);
  if (open.some(slot => !slot.startedAt)) throw new ConflictException('Inicie todas as placas antes de concluir a ordem.');
  if (open.length !== 1) throw new ConflictException('Mais de uma placa ainda imprime. Termine cada uma em Terminar placa.');
  return open[0].position;
}

export const skuOf = (order: LoadedOrder, productId: string) => order.items.find(item => item.productId === productId)?.product.sku
  ?? order.items.flatMap(item => item.consumption).find(row => row.inputId === productId)?.input.sku ?? productId;

export const recipeProductInclude = {
  type: true, recipe: { include: { input: true } }, colorRecipe: { include: { colorInput: { select: colorLabelSelect } } },
} as const satisfies Prisma.ProductInclude;
export type RecipeProduct = Prisma.ProductGetPayload<{ include: typeof recipeProductInclude }>;

export function requireManufactured<T extends { sku: string; active: boolean; type: { isManufactured: boolean } }>(product: T | undefined) {
  if (!product) throw new NotFoundException('Produto não encontrado.');
  if (!product.active || !product.type.isManufactured) throw new ConflictException(product.sku + ' não é um produto fabricado ativo.');
  return product;
}

/** A product can only enter a quote with a recipe whose exact inputs are all active: the recipe names what its plates consume. */
export function requireRecipe(product: RecipeProduct) {
  if (!product.recipe.length && !product.colorRecipe.length) throw new ConflictException(product.sku + ' ainda não tem ficha técnica.');
  const inactive = product.recipe.find(row => !row.input.active);
  if (inactive) throw new ConflictException('Insumo inativo na ficha de ' + product.sku + ': ' + inactive.input.sku + '.');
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
  Cliente: order.customerName, Contato: order.customerContact,
  Impressora: order.printer.name, 'Tempo (min)': order.estimatedMinutes, 'Observação': order.notes,
  Placas: slotValues(order.slots),
  Produtos: order.items.map(item => item.product.sku + ' × ' + item.planned.toFixed() + stockText(item) + ' · preço ' + (item.salePrice?.toFixed() ?? '—')).sort(),
  Insumos: inputValues(order),
  Despesas: currentExpenses(order).filter(row => row.value.gt(0)).map(row => expenseText(row, productId => skuOf(order, productId))).sort(),
  'Desconto (%)': order.discountPercent.toFixed(), 'Forma de pagamento': order.paymentMethod?.name ?? null, 'Taxa (%)': order.feePercent?.toFixed() ?? null,
});

type ResolvedInput = { productId: string; inputId: string; planned: Prisma.Decimal; colorInputId: string | null };
type KnownInput = { id: string; sku: string; lastPurchaseExpense: Prisma.Decimal | null };

/**
 * Turns what each plate consumes into exact inputs. An input must be active and never a product of the order; a color takes
 * the brand typed on the plate, the one chosen for the color, or the brands with the most free balance, shared by each plate
 * in proportion. An inactive input or brand only stays where the order already had it (`kept`).
 */
async function resolvePlates(
  tx: Prisma.TransactionClient, plates: (PlatePlan & { items: PlateItem[] })[], chosen: ColorBrand[], products: RecipeProduct[], kept: string[] = [],
) {
  const productIds = products.map(product => product.id);
  const rows = plates.flatMap((plate, index) => (plate.inputs ?? []).map(row => ({ ...row, index, loss: plate.lossPercent ?? zero })));
  const exactIds = [...new Set(rows.flatMap(row => !row.colorInputId && row.inputId ? [row.inputId] : []))];
  const exact = exactIds.length ? await tx.product.findMany({ where: { id: { in: exactIds } }, include: { type: true } }) : [];
  requirePlateConsumption(plates, {
    inputs: new Map(exact.map(input => [input.id, { id: input.id, sku: input.sku, active: input.active, isInput: input.type.isInput }])),
    recipeColors: productId => products.find(product => product.id === productId)?.colorRecipe.map(row => row.colorInput.id) ?? [],
    productIds, kept, skuOf: productId => products.find(product => product.id === productId)?.sku ?? productId,
  });
  const colorIds = [...new Set(rows.flatMap(row => row.colorInputId ? [row.colorInputId] : []))];
  const colors = colorIds.length ? await tx.colorInput.findMany({ where: { id: { in: colorIds } }, select: colorLabelSelect }) : [];
  if (colors.length !== colorIds.length) throw new NotFoundException('Cor não encontrada.');
  const brands = await brandPicker(tx, [{ sku: '', recipe: [], colorRecipe: colors.map(colorInput => ({ colorInput })) }], chosen.filter(row => colorIds.includes(row.colorInputId)));
  const known = new Map<string, KnownInput>([...exact, ...brands.members.values()].map(row => [row.id, row]));
  const resolved: ResolvedInput[][] = plates.map(() => []);
  const push = (index: number, row: ResolvedInput) => {
    const seen = resolved[index].find(line => line.productId === row.productId && line.inputId === row.inputId);
    if (seen) {
      seen.planned = seen.planned.plus(row.planned);
      seen.colorInputId ??= row.colorInputId;
    } else if (row.planned.gt(0)) resolved[index].push({ ...row });
  };
  for (const row of rows) if (!row.colorInputId) push(row.index, { productId: row.productId, inputId: row.inputId!, planned: storedDecimal(row.quantity), colorInputId: null });
  for (const color of colors) {
    const lines = rows.filter(row => row.colorInputId === color.id);
    const members = brands.colors.get(color.id) ?? [];
    for (const row of lines.filter(line => line.inputId)) {
      if (!members.some(member => member.id === row.inputId) && !kept.includes(row.inputId!)) throw new ConflictException('Escolha marcas ativas de ' + colorLabel(color) + '.');
      if (productIds.includes(row.inputId!)) throw new ConflictException('A marca de ' + colorLabel(color) + ' é um produto desta ordem.');
      if (!known.has(row.inputId!)) known.set(row.inputId!, await tx.product.findUniqueOrThrow({ where: { id: row.inputId! } }));
      push(row.index, { productId: row.productId, inputId: row.inputId!, planned: storedDecimal(row.quantity), colorInputId: color.id });
    }
    const open = lines.filter(line => !line.inputId);
    if (!open.length) continue;
    const picked = brands.pick(color, sumValues(open.map(row => withLoss(row.quantity, row.loss))), new Set());
    for (const row of open) {
      allocate(storedDecimal(row.quantity), picked.map(line => line.planned))
        .forEach((planned, index) => push(row.index, { productId: row.productId, inputId: picked[index].inputId, planned, colorInputId: color.id }));
    }
  }
  return { plates: resolved, known };
}

/** The order's plan: each plate's consumption grown by its lost material, plus the extras of each product. One line per product and input. */
function planOf(plates: { lossPercent?: Prisma.Decimal }[], resolved: ResolvedInput[][], items: { productId: string; extras: { inputId: string; quantity: Prisma.Decimal }[] }[]) {
  const rows: PlanRow[] = [];
  resolved.forEach((plate, index) => {
    for (const row of plate) {
      const planned = withLoss(row.planned, plates[index].lossPercent ?? zero);
      const seen = rows.find(line => line.productId === row.productId && line.inputId === row.inputId);
      if (seen) {
        seen.planned = seen.planned.plus(planned);
        seen.colorInputId ??= row.colorInputId;
      } else rows.push({ productId: row.productId, inputId: row.inputId, planned, originalInputId: null, colorInputId: row.colorInputId });
    }
  });
  return mergeExtras(rows, items.flatMap(item => item.extras.map(extra => ({ productId: item.productId, inputId: extra.inputId, planned: storedDecimal(extra.quantity) }))))
    .filter(row => row.planned.gt(0));
}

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
function orderWhere({ status, printerId, from, to }: OrderList, found: { text: string; number: number | null; productIds: string[] } | null): Prisma.ProductionOrderWhereInput {
  const start = dayRange(from, to);
  return {
    ...(status ? { status: { in: status } } : {}), ...(printerId ? { slots: { some: { printerId: { in: printerId } } } } : {}),
    AND: [
      ...(start ? [{ OR: [{ startedAt: start }, { startedAt: null, plannedStart: start }] }] : []),
      ...(found ? [{ OR: [
        { items: { some: { productId: { in: found.productIds } } } }, { customerName: { contains: found.text, mode: 'insensitive' as const } },
        ...(found.number === null ? [] : [{ number: found.number }]),
      ] }] : []),
    ],
  };
}
const panelDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' });
const maxScheduleDays = 62;
export const scheduleQuery = z.object({
  printerId: idField, from: dateField, to: dateField, ignoreOrderId: idField.optional(),
}).refine(({ from, to }) => to > from && to.getTime() - from.getTime() <= maxScheduleDays * 86_400_000, 'Período inválido para a agenda.');

@Injectable()
export class ProductionOrderService {
  constructor(@Inject(Database) private db: Database, @Inject(StockService) private stock: StockService) {}

  async load(tx: Prisma.TransactionClient, id: string) {
    const order = await tx.productionOrder.findUnique({ where: { id }, include: orderInclude });
    if (!order) throw new NotFoundException('Ordem de produção não encontrada.');
    auditContext({ Ordem: order.number });
    return order;
  }

  energyRate(tx: Prisma.TransactionClient) {
    return tx.productionSettings.findUniqueOrThrow({ where: { id: 'default' } }).then(settings => settings.energyRate);
  }

  /** Every scheduled or running plate of every order that may hold the printer in the period. */
  private async ordersAround(tx: Prisma.TransactionClient, printerId: string, period: Period, ignoreId?: string) {
    const slots = await tx.productionSlot.findMany({
      where: { printerId, ...(ignoreId ? { orderId: { not: ignoreId } } : {}), ...possibleSlotClashes(period) },
      select: slotScheduleFields, orderBy: [{ order: { number: 'asc' } }, { position: 'asc' }],
    });
    return slots.map(slotAsOrder).filter((slot): slot is ScheduledOrder => slot !== null);
  }

  /** Only numbers and times leave here, so the calendar reveals nothing about costs, products or customers. Pending plates hold nothing. */
  async schedule({ printerId, from, to, ignoreOrderId }: z.infer<typeof scheduleQuery>) {
    const window = { start: from, end: to };
    return { busy: busyWithin(await this.ordersAround(this.db, printerId, window, ignoreOrderId), window, new Date()) };
  }

  /** Runs inside the serializable transaction, so two people cannot book the same time at once. */
  async requireFreeSlot(tx: Prisma.TransactionClient, printerId: string, start: Date, minutes: number, ignoreId?: string) {
    const period = { start, end: new Date(start.getTime() + minutes * 60000) };
    const clash = findClash(await this.ordersAround(tx, printerId, period, ignoreId), period, new Date());
    if (clash) {
      const name = 'pela ordem #' + clash.order.number + (clash.order.plate ? ' (placa ' + clash.order.plate + ')' : '');
      throw new ConflictException('A impressora está ocupada ' + name + ', de ' + panelDate.format(clash.busy.start) + ' até ' + panelDate.format(clash.busy.end) + '.');
    }
  }

  /**
   * Checks the plates of an order: active printers (an inactive one only stays where it was), no overlap among the scheduled ones,
   * and a free printer for each scheduled plate that moved. Pending plates hold no printer.
   */
  private async requireSlots(tx: Prisma.TransactionClient, slots: PlatePlan[], current?: LoadedOrder) {
    requireApartSlots(slots);
    const printers = await tx.printer.findMany({ where: { id: { in: [...new Set(slots.map(slot => slot.printerId))] } } });
    for (const slot of slots) {
      const printer = printers.find(row => row.id === slot.printerId);
      if (!printer || (!printer.active && !current?.slots.some(row => row.printerId === printer.id))) throw new ConflictException('Escolha uma impressora ativa.');
      if (!slot.plannedStart) continue;
      const kept = current?.slots.some(row => row.printerId === slot.printerId && row.plannedStart?.getTime() === slot.plannedStart!.getTime() && row.minutes === slot.minutes);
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
    const where = orderWhere(filters, term && { text: filters.search!, number: term.number, productIds: await matchingProductIds(this.db, term.pattern) });
    const [energyRate, orders, total, printers, filterPrinters, products, paymentMethods, inputs] = await Promise.all([
      this.energyRate(this.db),
      this.ordersPage(page, sort, where),
      this.db.productionOrder.count({ where }),
      this.db.printer.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      // An inactive printer leaves the form, but its past orders can still be looked up.
      this.db.printer.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      // Any active manufactured product may be produced. Its recipe only suggests what the plates consume.
      this.db.product.findMany({
        where: { active: true, type: { isManufactured: true } },
        select: {
          id: true, sku: true, name: true, typeId: true, salePrice: true, marginPercent: true, printMinutes: true, printerId: true, ...colorChoiceSelect, ...productInclude,
          recipe: { select: { inputId: true, quantity: true } },
        },
        orderBy: { sku: 'asc' },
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
        id: product.id, sku: product.sku, name: product.name, symbol: symbolOf(product), printMinutes: product.printMinutes, printerId: product.printerId,
        unitId: product.unit.id, familyId: product.unit.familyId, typeId: product.typeId,
        ...productColors(product, seeCosts),
        // What one piece takes, only to suggest each plate's consumption. A line without quantity suggests nothing.
        recipe: {
          inputs: product.recipe.map(row => ({ inputId: row.inputId, quantity: row.quantity })),
          colors: product.colorRecipe.map(row => ({ colorInputId: row.colorInput.id, quantity: row.quantity })),
        },
        ...(seeCosts ? { salePrice: product.salePrice, marginPercent: product.marginPercent } : {}),
      })),
    };
  }

  create(data: OrderCreate, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.createIn(tx, data, userId, seeCosts);
      const numbers = await approveIntoOrder(tx, data.quoteIds, order.id);
      if (numbers.length) auditChange(null, { 'Orçamentos aprovados': numbers.map(number => '#' + number) });
      return { ...order, quotes: numbers };
    });
  }

  /** Checks and resolves what an order produces: products, plates, consumption, extras and pieces from stock. */
  private async plan(tx: Prisma.TransactionClient, data: Omit<OrderCreate, 'quoteIds' | 'manualExpenses'>, current?: LoadedOrder, currentCustomerId = current?.customerId ?? null) {
    const ids = data.items.map(item => item.productId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Inclua cada produto apenas uma vez.');
    const printers = await this.requireSlots(tx, data.slots, current);
    const products = await tx.product.findMany({ where: { id: { in: ids } }, include: recipeProductInclude });
    for (const item of data.items) {
      const product = products.find(row => row.id === item.productId);
      if (!current?.items.some(row => row.productId === item.productId)) requireManufactured(product);
      else if (!product) throw new NotFoundException('Produto não encontrado.');
    }
    const plates = withRecipeConsumption(plateContents(data.slots, plateProducts(data.items, products)), products);
    requirePlateInputs(plates);
    const kept = current ? [...new Set(current.items.flatMap(item => item.consumption.map(row => row.inputId)))] : [];
    const resolved = await resolvePlates(tx, plates, data.colorBrands, products, kept);
    const extras = await requireExtras(tx, data.items, ids, kept);
    await this.requireStockPieces(tx, data.items, products, current?.id);
    const rows = planOf(plates, resolved.plates, data.items);
    const uses = new Map<string, InputUse & { sku: string }>();
    for (const row of rows) {
      const input = resolved.known.get(row.inputId) ?? extras.find(line => line.id === row.inputId)
        ?? current?.items.flatMap(item => item.consumption).find(line => line.inputId === row.inputId)?.input;
      uses.set(row.inputId, {
        sku: input?.sku ?? row.inputId, unitExpense: input?.lastPurchaseExpense ?? null, quantity: (uses.get(row.inputId)?.quantity ?? zero).plus(row.planned),
      });
    }
    // Without a registered customer or a name the order has no customer at all.
    const customer = data.customerId || data.customerName
      ? await resolveCustomer(tx, { customerId: data.customerId, customerName: data.customerName ?? undefined, customerContact: data.customerContact }, currentCustomerId)
      : null;
    return { printers, products, plates, resolved: resolved.plates, rows, uses, customer };
  }

  /** The order's own fields that come from the form. A registered customer lends what was not typed. */
  private orderData(data: Omit<OrderCreate, 'quoteIds' | 'manualExpenses'>, plan: Awaited<ReturnType<ProductionOrderService['plan']>>, seeCosts: boolean, current?: LoadedOrder) {
    const items = data.items.map(item => {
      const before = current?.items.find(row => row.productId === item.productId);
      const product = plan.products.find(row => row.id === item.productId)!;
      const fromStock = item.fromStock === undefined ? before?.fromStock ?? zero : storedDecimal(item.fromStock);
      return {
        productId: item.productId, planned: storedDecimal(item.quantity), fromStock,
        // The registered price and margin are the starting point. Changing them here affects only this order.
        salePrice: item.salePrice === undefined ? before ? before.salePrice : product.salePrice : item.salePrice && storedDecimal(item.salePrice),
        marginPercent: seeCosts && item.marginPercent !== undefined ? item.marginPercent : before ? before.marginPercent : product.marginPercent,
        consumption: { create: plan.rows.filter(row => row.productId === item.productId).map(row => ({
          inputId: row.inputId, planned: row.planned, originalInputId: row.originalInputId, colorInputId: row.colorInputId,
        })) },
      };
    });
    return {
      ...slotSummary(data.slots), slots: { create: slotRows(plan.plates.map((plate, index) => ({ ...plate, resolved: plan.resolved[index] }))) },
      customerId: plan.customer?.customerId ?? null, customerName: plan.customer?.customerName ?? null, customerContact: plan.customer?.customerContact ?? null,
      items: { create: items },
    };
  }

  /**
   * Runs inside the caller's transaction, so an approved quote and its order are saved together or not at all. The quote's own
   * customer comes as `currentCustomerId`, so a customer inactivated after the quote never blocks its approval.
   */
  async createIn(tx: Prisma.TransactionClient, data: Omit<OrderCreate, 'quoteIds'>, userId: string, seeCosts: boolean, currentCustomerId: string | null = null) {
    const plan = await this.plan(tx, data, undefined, currentCustomerId);
    requireExpenseProducts(data.manualExpenses, data.items.map(item => item.productId));
    const payment = await this.paymentMethod(tx, data.paymentMethodId);
    const expenses = [
      ...[...plan.uses].map(([inputId, use]) => ({ source: 'INPUT' as const, inputId, title: 'Despesas de compra · ' + use.sku, value: suggestedExpense(use) })),
      ...data.manualExpenses.map(row => ({
        source: 'MANUAL' as const, title: row.title, value: storedDecimal(row.value), edited: true, charged: row.charged, productId: row.productId,
      })),
    ];
    const order = await tx.productionOrder.create({
      data: {
        ...this.orderData(data, plan, seeCosts), userId, notes: data.notes || null,
        discountPercent: data.discountPercent ?? 0, paymentMethodId: payment?.id ?? null, feePercent: data.feePercent ?? null,
        expenses: { create: expenses },
      },
      include: orderInclude,
    });
    auditChange(null, {
      Ordem: order.number, Cliente: order.customerName, Impressora: plan.printers.find(row => row.id === data.slots[0].printerId)!.name,
      'Situação': statusNames.PLANNED, Placas: slotValues(order.slots),
      Produtos: order.items.map(item => item.product.sku + ' × ' + item.planned.toFixed() + stockText(item)).sort(), Insumos: inputValues(order),
      'Desconto (%)': order.discountPercent.toFixed(), 'Forma de pagamento': payment?.name ?? null,
      Despesas: expenses.filter(row => row.value.gt(0)).map(row => expenseText(row, productId => skuOf(order, productId))).sort(),
    });
    return presentOrder(order, seeCosts);
  }

  /** A planned order has moved nothing yet, so its plates and lines are rebuilt from what the edit decided. */
  update(id: string, data: z.infer<typeof updateFields>, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.load(tx, id);
      if (order.status !== 'PLANNED') throw new ConflictException('Só uma ordem planejada pode ser editada.');
      const plan = await this.plan(tx, data, order);
      const payment = data.paymentMethodId === undefined ? order.paymentMethod : await this.paymentMethod(tx, data.paymentMethodId, order.paymentMethodId);
      const typedExpenses = new Map(data.inputExpenses.map(row => [row.inputId, row.value && storedDecimal(row.value)]));
      if ([...typedExpenses.keys()].some(inputId => !plan.uses.has(inputId))) throw new BadRequestException('Despesa de insumo fora da ordem.');
      const current = currentExpenses(order).filter(row => row.source === 'INPUT').map(row => ({ inputId: row.inputId!, value: row.value, edited: row.edited }));
      const inputExpenses = planExpenses(current, new Map(), plan.uses, typedExpenses).map(row => ({
        ...row, source: 'INPUT' as const, title: 'Despesas de compra · ' + plan.uses.get(row.inputId)!.sku,
      }));
      const manual = (data.manualExpenses ?? order.expenses.filter(row => row.source === 'MANUAL'))
        .map(row => ({ source: 'MANUAL' as const, title: row.title, value: storedDecimal(row.value), edited: true, charged: row.charged, productId: row.productId }));
      requireExpenseProducts(manual, data.items.map(item => item.productId));
      await tx.productionConsumption.deleteMany({ where: { orderId: id } });
      await tx.productionItem.deleteMany({ where: { orderId: id } });
      await tx.productionExpense.deleteMany({ where: { orderId: id } });
      await tx.productionSlot.deleteMany({ where: { orderId: id } });
      const updated = await tx.productionOrder.update({
        where: { id },
        data: {
          ...this.orderData(data, plan, seeCosts, order),
          notes: data.notes === undefined ? order.notes : data.notes || null,
          discountPercent: data.discountPercent ?? order.discountPercent, paymentMethodId: payment?.id ?? null,
          feePercent: data.feePercent === undefined ? order.feePercent : data.feePercent,
          expenses: { create: [...inputExpenses, ...manual] },
        },
        include: orderInclude,
      });
      await followOrder(tx, updated);
      auditChange(planValues(order), planValues(updated));
      return presentOrder(updated, seeCosts);
    });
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

  /** The order's own dates follow its plates: the earliest scheduled or real start and the latest end. */
  async refreshDates(tx: Prisma.TransactionClient, id: string) {
    const slots = await tx.productionSlot.findMany({ where: { orderId: id } });
    const order = await tx.productionOrder.findUniqueOrThrow({ where: { id } });
    const summary = slotSummary(slots.map(slot => ({ ...slot, plannedStart: slot.startedAt ?? slot.plannedStart })), order.createdAt);
    const ends = slots.flatMap(slot => slot.expectedEnd ? [slot.expectedEnd.getTime()] : []);
    await tx.productionOrder.update({
      where: { id },
      data: {
        estimatedMinutes: summary.estimatedMinutes, plannedStart: summary.plannedStart,
        expectedEnd: ends.length ? new Date(Math.max(...ends)) : summary.expectedEnd,
      },
    });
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
          const amount = sumValues([...before.map(line => line.used ?? zero), shares[index]]);
          const paid = sumValues([...before.map(line => (line.used ?? zero).times(line.unitCost ?? 0)), shares[index].times(row.input.currentCost ?? 0)]);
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

export const seesCosts = (request: Authenticated) => canAccess(request.identity.permissions, 'stock:view');

@Controller('production/orders')
export class ProductionOrderController {
  constructor(@Inject(ProductionOrderService) private orders: ProductionOrderService) {}

  @Require('production:view')
  @Get()
  async overview(@Req() request: Authenticated, @Query() query: unknown) {
    const view = await this.orders.overview(parse(orderListFields, query), seesCosts(request));
    // Reused pieces may go to a product created on the spot, which needs catalog:operate.
    return { ...view, createProducts: canAccess(request.identity.permissions, 'catalog:operate') };
  }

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
  @Audit('Cancelar ordem de produção')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.orders.cancel(parse(idField, id), parse(cancelFields, body), request.identity.id, seesCosts(request));
  }
}
