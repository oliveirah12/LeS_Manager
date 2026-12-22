import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { MovementKind, Prisma, Product } from '@prisma/client';
import { z } from 'zod';
import {
  CatalogService, defaultProductType, inBase, marginField, maxMeasures, productInclude, purchaseUrlField, repeatedMeasure, symbolField,
} from '../catalog/catalog';
import { coverable, printMinutesField } from '../catalog/pricing';
import { formsCycle } from '../catalog/recipe';
import { auditChange, auditContext } from '../audit/recorder';
import { purchaseDateField, storedDate } from '../purchases/rules';
import { costItemFields, costSummary } from '../registrations/costs';
import { reservations } from './reservations';
import { averageCost, costPerBaseUnit, sumValues } from './cost';
import { piecesInStock } from '../production/correction-rules';

/** Entries that bring their own cost and so recalculate the moving average. Every other movement keeps it. */
export const averagingKinds: MovementKind[] = ['PURCHASE', 'INITIAL', 'PRODUCTION_IN', 'PRODUCTION_ADJUST_IN', 'PURCHASE_ADJUST_IN'];
import {
  DailyTask, Database, decimalField, idField, money, nameField, nonnegative, parse, positive, serial, skuField, storedDecimal,
} from '../shared';

const previewAge = 7 * 24 * 60 * 60 * 1000;
const costAccess = 'Seu perfil não cadastra custos. Remova a aba Custos da planilha ou peça o acesso de operação em Cadastros.';

export const movementFields = z.object({
  productId: idField, unitId: idField, kind: z.enum(['OUT', 'ADJUSTMENT']),
  quantity: decimalField, reason: nameField, acknowledgeNoInputs: z.boolean().optional(),
});
export const kitOutFields = z.object({ quantity: positive.refine(value => value.isInteger(), 'Informe a quantidade inteira de kits'), reason: nameField });
const countRow = z.object({ sku: skuField, quantity: nonnegative, unit: nameField });
export const countFields = z.object({ rows: z.array(countRow).min(1).max(500) });
const initialRow = z.object({
  sku: skuField, name: nameField, type: nameField.optional(), unit: nameField, quantity: nonnegative,
  unitCost: nonnegative.optional(), totalCost: nonnegative.optional(),
  wastePercent: nonnegative.refine(value => value.lte(100) && value.decimalPlaces() <= 2, 'Informe a perda entre 0 e 100, com até 2 casas').optional(),
  group: nameField.optional(), brand: nameField.optional(), color: nameField.optional(), department: nameField.optional(),
  minStock: nonnegative.optional(), marginPercent: marginField.optional(), salePrice: positive.optional(),
  lengthMm: positive.optional(), widthMm: positive.optional(), heightMm: positive.optional(), diameterMm: positive.optional(),
  purchaseUrl: purchaseUrlField.optional(), purchaseDate: purchaseDateField.optional(), supplier: nameField.optional(), purchaseExpenses: nonnegative.optional(),
  printMinutes: printMinutesField.optional(), printer: nameField.optional(),
  // Names of registered costs, or of costs in this batch, separated by semicolons. A stored preview keeps the list.
  linkedCosts: z.preprocess(value => Array.isArray(value) ? value.join(';') : value, z.string().trim().max(2000))
    .transform(text => text.split(';').map(name => name.trim()).filter(Boolean)).optional(),
}).refine(row => row.unitCost === undefined || row.totalCost === undefined, 'Use apenas uma coluna de custo.')
  .refine(row => row.quantity.eq(0) || row.unitCost !== undefined || row.totalCost !== undefined, 'Informe o custo do saldo inicial.')
  .refine(row => row.totalCost === undefined || row.quantity.gt(0), 'O custo total exige quantidade maior que zero.')
  .refine(row => row.purchaseExpenses === undefined || row.quantity.gt(0), 'As despesas da compra exigem quantidade maior que zero.');
const initialRecipe = z.object({ product: skuField, input: skuField, quantity: positive, unit: nameField });
const initialMeasure = z.object({ sku: skuField, name: nameField, value: positive, unit: symbolField });
// The spreadsheet uses labels, and a stored preview uses the ids, so both read the same way.
const costLabels: Record<string, string> = { Valor: 'VALUE', Percentual: 'PERCENT', Custo: 'COST', Venda: 'SALE' };
const costChoice = (value: unknown) => typeof value === 'string' ? costLabels[value.trim()] ?? value : value;
const initialCost = z.preprocess(row => row && typeof row === 'object' && 'mode' in row
  ? { ...row, mode: costChoice(row.mode), ...('base' in row ? { base: costChoice(row.base) } : {}) } : row, costItemFields);
export const initialFields = z.object({
  rows: z.array(initialRow).min(1).max(500), recipes: z.array(initialRecipe).max(500).default([]), measures: z.array(initialMeasure).max(500).default([]),
  costs: z.array(initialCost).max(100).default([]),
});
type Count = z.infer<typeof countFields>;
type Initial = z.infer<typeof initialFields>;
const initialDecimals = [
  'quantity', 'unitCost', 'totalCost', 'wastePercent', 'minStock', 'marginPercent', 'salePrice', 'lengthMm', 'widthMm', 'heightMm', 'diameterMm', 'purchaseExpenses',
  'printMinutes',
] as const;

/** Groups the measures by SKU, applying the same limits as the product form. */
function measuresBySku(data: Initial) {
  const grouped = new Map<string, { name: string; value: Prisma.Decimal; unit: string }[]>();
  for (const { sku, ...measure } of data.measures) {
    if (!data.rows.some(row => row.sku === sku)) throw new BadRequestException('A medida precisa ser de um SKU desta carga: ' + sku + '.');
    grouped.set(sku, [...(grouped.get(sku) ?? []), measure]);
  }
  for (const [sku, rows] of grouped) {
    if (rows.length > maxMeasures) throw new BadRequestException('Use até ' + maxMeasures + ' medidas no SKU ' + sku + '.');
    if (repeatedMeasure(rows)) throw new BadRequestException('Medida repetida no SKU ' + sku + '.');
  }
  return grouped;
}

function distinctSkus(rows: { sku: string }[]) {
  if (new Set(rows.map(row => row.sku)).size !== rows.length) throw new BadRequestException('Há SKUs repetidos no lote.');
}

@Injectable()
export class StockService {
  constructor(@Inject(Database) private db: Database, @Inject(CatalogService) private catalog: CatalogService) {}

  /** Balance held by running prints and draft sales. A finishing order or a concluding sale leaves its own reservation out. */
  async reservedBalance(tx: Prisma.TransactionClient, productId: string, exceptOrderId?: string, exceptSaleId?: string) {
    return (await reservations(tx, { productIds: [productId], exceptOrderId, exceptSaleId }))(productId);
  }

  /**
   * How many units of one source are still in the balance: the movements `own` marks, replayed from the first of them.
   * The average pools all units, so each foreign output takes its proportional share.
   */
  async ownInStock(tx: Prisma.TransactionClient, product: Product, first: Date, own: (row: { kind: MovementKind; productionOrderId: string | null; purchaseId: string | null }) => boolean) {
    const rows = await tx.movement.findMany({ where: { productId: product.id, createdAt: { gte: first } }, orderBy: { createdAt: 'asc' } });
    // Movements of one transaction can share a timestamp, and there the entry always comes before the shipment.
    const ordered = rows.map((row, index) => ({ row, index })).sort((a, b) =>
      a.row.createdAt.getTime() - b.row.createdAt.getTime() || Number(b.row.quantity.gt(0)) - Number(a.row.quantity.gt(0)) || a.index - b.index).map(({ row }) => row);
    const opening = product.quantity.minus(sumValues(ordered.map(row => row.quantity)));
    return piecesInStock(opening, ordered.map(row => ({ kind: row.kind, quantity: row.quantity, own: own(row) })));
  }

  async record(
    tx: Prisma.TransactionClient, product: Product, quantity: Prisma.Decimal,
    kind: MovementKind, userId: string, reason: string, unitCost = product.currentCost, kitId?: string, productionOrderId?: string, saleId?: string,
    purchaseId?: string,
  ) {
    if (!product.active) throw new ConflictException('O produto ' + product.sku + ' está inativo.');
    const balance = storedDecimal(product.quantity.plus(quantity));
    if (balance.lt(0)) throw new ConflictException('Saldo insuficiente para ' + product.sku + '.');
    // A physical count records what exists, so only operational outputs respect the reservation.
    if (quantity.lt(0) && kind !== 'INVENTORY' && balance.lt(await this.reservedBalance(tx, product.id, productionOrderId, saleId))) {
      throw new ConflictException('O saldo de ' + product.sku + ' está reservado para uma impressão em andamento ou uma venda em rascunho.');
    }
    // Entries with their own cost update the moving average; other movements keep it.
    const updatedCost = averagingKinds.includes(kind) && unitCost !== null
      ? storedDecimal(averageCost(product.quantity, product.currentCost, quantity, unitCost)) : product.currentCost;
    await tx.product.update({
      where: { id: product.id },
      data: {
        quantity: balance, currentCost: updatedCost, revision: { increment: 1 },
        ...(kind === 'PURCHASE' ? { lastPurchaseCost: unitCost } : {}),
      },
    });
    auditChange(
      { [product.sku + ' · saldo']: product.quantity, [product.sku + ' · custo médio']: product.currentCost },
      { [product.sku + ' · saldo']: balance, [product.sku + ' · custo médio']: updatedCost },
    );
    return tx.movement.create({ data: { productId: product.id, userId, quantity, kind, reason, unitCost, kitId, productionOrderId, saleId, purchaseId } });
  }

  movement(data: z.infer<typeof movementFields>, userId: string) {
    if (data.quantity.eq(0) || (data.kind !== 'ADJUSTMENT' && data.quantity.lt(0))) {
      throw new BadRequestException('Informe uma quantidade válida para a operação.');
    }
    auditContext({ Tipo: ({ OUT: 'Saída', ADJUSTMENT: 'Ajuste' } as const)[data.kind], Motivo: data.reason });
    return serial(this.db, async tx => {
      const product = await tx.product.findUnique({ where: { id: data.productId }, include: { unit: true, type: true } });
      const unit = await tx.unit.findUnique({ where: { id: data.unitId } });
      if (!product || !unit) throw new NotFoundException('Produto ou unidade não encontrado.');
      const amount = inBase(unit, product.unit.familyId, data.quantity);
      // A manual entry of a manufactured product adds pieces without taking their inputs from stock.
      if (product.type.isManufactured && data.kind !== 'OUT' && data.quantity.gt(0)) {
        if (!data.acknowledgeNoInputs) {
          throw new ConflictException('Esta entrada não baixa insumos. Confirme que está ciente ou use uma ordem de produção.');
        }
        auditContext({ 'Entrada sem baixa de insumos': 'Confirmada' });
      }
      return this.record(tx, product, data.kind === 'OUT' ? amount.neg() : amount, data.kind, userId, data.reason);
    });
  }

  kitOut(id: string, data: z.infer<typeof kitOutFields>, userId: string) {
    auditContext({ 'Quantidade de kits': data.quantity, Motivo: data.reason });
    return serial(this.db, async tx => {
      const kit = await tx.kit.findUnique({
        where: { id }, include: { components: { orderBy: { productId: 'asc' }, include: { product: true } } },
      });
      if (!kit) throw new NotFoundException('Kit não encontrado.');
      if (!kit.active) throw new ConflictException('O kit ' + kit.sku + ' está inativo.');
      const movements = [];
      for (const item of kit.components) {
        const amount = storedDecimal(item.quantity.times(data.quantity)).neg();
        movements.push(await this.record(tx, item.product, amount, 'KIT_OUT', userId, data.reason, item.product.currentCost, id));
      }
      return movements;
    });
  }

  async previewCount(data: Count, userId: string) {
    distinctSkus(data.rows);
    return serial(this.db, async tx => {
      const [products, units] = await Promise.all([
        tx.product.findMany({ where: { sku: { in: data.rows.map(row => row.sku) } }, include: { unit: true } }),
        tx.unit.findMany({ where: { symbol: { in: data.rows.map(row => row.unit) } } }),
      ]);
      const rows = data.rows.map(row => {
        const product = products.find(item => item.sku === row.sku);
        const unit = units.find(item => item.symbol === row.unit);
        if (!product || !unit) throw new BadRequestException('SKU ou unidade desconhecido: ' + row.sku);
        if (!product.active) throw new BadRequestException('Produto inativo: ' + row.sku);
        return {
          productId: product.id, expected: product.quantity, counted: inBase(unit, product.unit.familyId, row.quantity), revision: product.revision,
        };
      });
      const batch = await tx.inventoryBatch.create({
        data: { userId, rows: { create: rows } },
        include: { rows: { include: { product: { select: { sku: true, name: true, ...productInclude } } } } },
      });
      return { ...batch, rows: batch.rows.map(row => ({ ...row, difference: row.counted.minus(row.expected) })) };
    });
  }

  confirmCount(id: string, userId: string) {
    return serial(this.db, async tx => {
      const batch = await tx.inventoryBatch.findFirst({
        where: { id, userId }, include: { rows: { orderBy: { productId: 'asc' }, include: { product: true } } },
      });
      if (!batch) throw new NotFoundException('Prévia não encontrada.');
      if (batch.confirmedAt) return { id, confirmedAt: batch.confirmedAt };
      const changed = batch.rows.filter(row => row.revision !== row.product.revision);
      if (changed.length) throw new ConflictException('Confira novamente os SKUs movimentados: ' + changed.map(row => row.product.sku).join(', '));
      for (const row of batch.rows) {
        const difference = row.counted.minus(row.expected);
        if (!difference.eq(0)) await this.record(tx, row.product, difference, 'INVENTORY', userId, 'Inventário ' + id);
      }
      const confirmedAt = new Date();
      await tx.inventoryBatch.update({ where: { id }, data: { confirmedAt } });
      return { id, confirmedAt };
    });
  }

  private async initialLookups(tx: Prisma.TransactionClient, data: Initial) {
    const linkedNames = [...new Set(data.rows.flatMap(row => row.linkedCosts ?? []))];
    const [existing, units, references, types, storedInputs, suppliers, storedCosts, printers, linkable] = await Promise.all([
      tx.product.findMany({ where: { sku: { in: data.rows.map(row => row.sku) } }, select: { sku: true } }),
      tx.unit.findMany({ where: { symbol: { in: [...data.rows, ...data.recipes].map(row => row.unit) } } }),
      tx.reference.findMany(),
      tx.productType.findMany(),
      tx.product.findMany({ where: { sku: { in: data.recipes.map(row => row.input) } }, include: { unit: true, type: true } }),
      tx.supplier.findMany({ where: { active: true, name: { in: data.rows.flatMap(row => row.supplier ? [row.supplier] : []) } }, select: { id: true, name: true } }),
      tx.costItem.findMany({ where: { name: { in: data.costs.map(cost => cost.name) } }, select: { name: true } }),
      tx.printer.findMany({ where: { active: true, name: { in: data.rows.flatMap(row => row.printer ? [row.printer] : []) } }, select: { id: true, name: true } }),
      tx.costItem.findMany({ where: { active: true, name: { in: linkedNames } }, select: { name: true, mode: true, base: true, value: true, active: true } }),
    ]);
    // A linked cost may be registered already or come in the Custos tab of this batch.
    const costTerms = [...linkable, ...data.costs.filter(cost => cost.active)];
    if (existing.length) throw new ConflictException('SKUs já cadastrados: ' + existing.map(product => product.sku).join(', '));
    if (storedCosts.length) throw new ConflictException('Custos já cadastrados: ' + storedCosts.map(cost => cost.name).join(', '));
    if (new Set(data.costs.map(cost => cost.name)).size !== data.costs.length) throw new BadRequestException('Há custos repetidos no lote.');
    const measures = measuresBySku(data);
    const items = data.rows.map(row => {
      const unit = units.find(item => item.symbol === row.unit);
      if (!unit) throw new BadRequestException('Unidade desconhecida no SKU ' + row.sku + ': ' + row.unit);
      const type = row.type ? types.find(item => item.name === row.type) : types.find(item => item.id === defaultProductType);
      if (!type) throw new BadRequestException('Tipo desconhecido no SKU ' + row.sku + ': ' + row.type);
      if (row.wastePercent?.gt(0) && !type.isManufactured) throw new BadRequestException('Perda só vale para produto fabricado: ' + row.sku + '.');
      const find = (kind: 'GRUPO' | 'MARCA' | 'COR' | 'DEPARTAMENTO', name?: string) => {
        if (!name) return undefined;
        const reference = references.find(item => item.kind === kind && item.name === name);
        if (!reference) throw new BadRequestException('Classificação desconhecida no SKU ' + row.sku + ': ' + name);
        return reference.id;
      };
      if ((row.printMinutes || row.printer) && !type.isManufactured) throw new BadRequestException('Tempo por peça e impressora só valem para produto fabricado: ' + row.sku + '.');
      const printer = row.printer ? printers.find(item => item.name === row.printer) : undefined;
      if (row.printer && !printer) throw new BadRequestException('Impressora desconhecida ou inativa no SKU ' + row.sku + ': ' + row.printer);
      const linked = (row.linkedCosts ?? []).map(name => {
        const cost = costTerms.find(item => item.name === name);
        if (!cost) throw new BadRequestException('Custo desconhecido ou inativo no SKU ' + row.sku + ': ' + name);
        return cost;
      });
      if (new Set(row.linkedCosts).size !== linked.length) throw new BadRequestException('Custo repetido no SKU ' + row.sku + '.');
      if (!coverable(row.marginPercent ?? null, linked)) {
        throw new BadRequestException('No SKU ' + row.sku + ', a margem somada aos custos sobre a venda chega a 100%.');
      }
      const supplier = row.supplier ? suppliers.find(item => item.name === row.supplier) : undefined;
      if (row.supplier && !supplier) throw new BadRequestException('Fornecedor desconhecido ou inativo no SKU ' + row.sku + ': ' + row.supplier);
      const quantity = inBase(unit, unit.familyId, row.quantity);
      const cost = row.totalCost !== undefined ? storedDecimal(costPerBaseUnit(row.totalCost, quantity))
        : row.unitCost !== undefined ? storedDecimal(money(row.unitCost.div(unit.factor))) : null;
      return {
        product: {
          sku: row.sku, name: row.name, typeId: type.id, wastePercent: row.wastePercent, unitId: unit.id,
          groupId: find('GRUPO', row.group), brandId: find('MARCA', row.brand),
          colorId: find('COR', row.color), departmentId: find('DEPARTAMENTO', row.department),
          minStock: row.minStock, marginPercent: row.marginPercent, salePrice: row.salePrice,
          lengthMm: row.lengthMm, widthMm: row.widthMm, heightMm: row.heightMm, diameterMm: row.diameterMm,
          purchaseUrl: row.purchaseUrl, measures: measures.get(row.sku), printMinutes: row.printMinutes, printerId: printer?.id,
        },
        linkedCosts: row.linkedCosts ?? [], printerName: printer?.name,
        quantity, cost, type, familyId: unit.familyId,
        // The expense is shown with the last purchase and stays out of the average.
        lastPurchase: row.purchaseDate || supplier || row.purchaseExpenses !== undefined ? {
          lastPurchaseCost: cost, lastPurchaseAt: row.purchaseDate ? storedDate(row.purchaseDate) : null, lastSupplierId: supplier?.id ?? null,
          lastPurchaseExpense: row.purchaseExpenses === undefined ? null : storedDecimal(costPerBaseUnit(row.purchaseExpenses, quantity)),
        } : null,
      };
    });
    const seen = new Set<string>();
    const recipes = data.recipes.map(row => {
      const label = row.product + ' / ' + row.input;
      if (seen.has(label)) throw new BadRequestException('Insumo repetido na ficha: ' + label + '.');
      seen.add(label);
      const product = items.find(item => item.product.sku === row.product);
      if (!product) throw new BadRequestException('A ficha precisa ser de um SKU desta carga: ' + row.product + '.');
      if (!product.type.isManufactured) throw new BadRequestException(row.product + ' não é de um tipo fabricado.');
      if (row.product === row.input) throw new BadRequestException('Um produto não pode consumir a si mesmo: ' + row.product + '.');
      const batchInput = items.find(item => item.product.sku === row.input);
      const stored = storedInputs.find(item => item.sku === row.input);
      if (!batchInput && !stored) throw new BadRequestException('Insumo não encontrado: ' + row.input + '.');
      if (stored && !stored.active) throw new BadRequestException('Insumo inativo: ' + row.input + '.');
      if (!(batchInput?.type ?? stored!.type).isInput) throw new BadRequestException(row.input + ' não é de um tipo usado como insumo.');
      const unit = units.find(item => item.symbol === row.unit);
      if (!unit) throw new BadRequestException('Unidade desconhecida na ficha ' + label + ': ' + row.unit);
      return { product: row.product, input: row.input, inputId: stored?.id, quantity: inBase(unit, batchInput?.familyId ?? stored!.unit.familyId, row.quantity) };
    });
    // Stored products never consume a new SKU, so a cycle can only exist among the rows of this batch.
    const edges = recipes.map(row => ({ productId: row.product, inputId: row.input }));
    for (const sku of new Set(recipes.map(row => row.product))) {
      if (formsCycle(sku, edges.filter(edge => edge.productId === sku).map(edge => edge.inputId), edges)) {
        throw new BadRequestException('A ficha faria ' + sku + ' consumir a si mesmo por meio de outro insumo.');
      }
    }
    return { items, recipes };
  }

  previewInitial(data: Initial, userId: string, registersCosts: boolean) {
    if (data.costs.length && !registersCosts) throw new ForbiddenException(costAccess);
    distinctSkus(data.rows);
    return serial(this.db, async tx => {
      const { items } = await this.initialLookups(tx, data);
      const rows = data.rows.map(row => ({
        ...row, ...Object.fromEntries(initialDecimals.flatMap(key => row[key] === undefined ? [] : [[key, row[key].toFixed()]])),
      }));
      const recipes = data.recipes.map(row => ({ ...row, quantity: row.quantity.toFixed() }));
      const measures = data.measures.map(row => ({ ...row, value: row.value.toFixed() }));
      const costs = data.costs.map(row => ({ ...row, value: row.value.toFixed() }));
      const batch = await tx.initialImport.create({ data: { userId, data: { rows, recipes, measures, costs } as unknown as Prisma.InputJsonValue } });
      return {
        id: batch.id, recipes, measures, costs,
        rows: rows.map((row, index) => {
          const { unitCost, totalCost, quantity } = data.rows[index];
          // Cost per declared unit, shown before confirming. The stored value is per base unit.
          const declaredCost = totalCost === undefined ? unitCost : costPerBaseUnit(totalCost, quantity);
          return { ...row, typeName: items[index].type.name, declaredCost: declaredCost?.toFixed() ?? null };
        }),
      };
    });
  }

  confirmInitial(id: string, userId: string, registersCosts: boolean) {
    return serial(this.db, async tx => {
      const batch = await tx.initialImport.findFirst({ where: { id, userId } });
      if (!batch) throw new NotFoundException('Prévia não encontrada.');
      if (batch.confirmedAt) return { id, confirmedAt: batch.confirmedAt };
      // Previews created before the technical sheet stored only the list of rows.
      const data = parse(initialFields, Array.isArray(batch.data) ? { rows: batch.data } : batch.data);
      if (data.costs.length && !registersCosts) throw new ForbiddenException(costAccess);
      const { items, recipes } = await this.initialLookups(tx, data);
      // Costs of the batch come first, so the products can link to them.
      if (data.costs.length) {
        await tx.costItem.createMany({ data: data.costs });
        auditChange(null, Object.fromEntries(data.costs.map(cost => ['Custo ' + cost.name, costSummary(cost)])));
      }
      const costIds = new Map((await tx.costItem.findMany({
        where: { name: { in: items.flatMap(item => item.linkedCosts) } }, select: { id: true, name: true },
      })).map(cost => [cost.name, cost.id]));
      const ids = new Map<string, string>();
      for (const item of items) {
        const product = await this.catalog.createProduct(tx, item.product);
        ids.set(product.sku, product.id);
        const { minStock, marginPercent, salePrice, printMinutes } = item.product;
        if (item.linkedCosts.length) {
          await tx.productCost.createMany({ data: item.linkedCosts.map(name => ({ productId: product.id, costItemId: costIds.get(name)! })) });
        }
        auditChange(null, {
          ...(minStock ? { [product.sku + ' · estoque mínimo']: minStock } : {}),
          ...(marginPercent ? { [product.sku + ' · margem desejada (%)']: marginPercent } : {}),
          ...(salePrice ? { [product.sku + ' · preço de venda']: salePrice } : {}),
          ...(printMinutes ? { [product.sku + ' · tempo por peça (min)']: printMinutes } : {}),
          ...(item.printerName ? { [product.sku + ' · impressora']: item.printerName } : {}),
          ...(item.linkedCosts.length ? { [product.sku + ' · custos vinculados']: [...item.linkedCosts].sort() } : {}),
        });
        if (!item.quantity.eq(0) || item.cost !== null) {
          await this.record(tx, product, item.quantity, 'INITIAL', userId, 'Carga inicial ' + id, item.cost);
        }
        if (item.lastPurchase) await tx.product.update({ where: { id: product.id }, data: item.lastPurchase });
      }
      if (recipes.length) {
        auditContext({ 'Linhas de ficha técnica': recipes.length });
        await tx.productInput.createMany({
          data: recipes.map(row => ({ productId: ids.get(row.product)!, inputId: row.inputId ?? ids.get(row.input)!, quantity: row.quantity })),
        });
      }
      if (data.measures.length) auditContext({ 'Linhas de medidas': data.measures.length });
      const confirmedAt = new Date();
      await tx.initialImport.update({ where: { id }, data: { confirmedAt } });
      return { id, confirmedAt };
    });
  }
}

/** Removes previews that were never confirmed after a week. Confirmed ones stay as history. */
@Injectable()
export class PreviewCleanup extends DailyTask {
  constructor(@Inject(Database) private db: Database) { super(); }

  async removeExpired(now = new Date()) {
    const where = { confirmedAt: null, createdAt: { lt: new Date(now.getTime() - previewAge) } };
    // Inventory rows go with their batch through the cascade in the schema.
    await this.db.inventoryBatch.deleteMany({ where });
    await this.db.initialImport.deleteMany({ where });
  }

  protected async run() {
    await this.removeExpired().catch(() => console.error('Falha ao remover prévias não confirmadas.'));
  }
}
