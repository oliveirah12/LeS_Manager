import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Inject, Injectable, NotFoundException, Param, Patch, Post, Query, Req,
} from '@nestjs/common';
import { Prisma, SaleStatus } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { canAccess } from '../access/security';
import { Audit, auditChange, auditContext } from '../audit/recorder';
import { productInclude } from '../catalog/catalog';
import { matchingProductIds, orderSearch } from '../production/order-search';
import { orderSale, saleFields, saleResult } from '../production/sale';
import { optionalText } from '../registrations/company';
import { Database, dayRange, idField, listFilter, nameField, parse, positive, serial, sortField, symbolOf } from '../shared';
import { sumValues } from '../stock/cost';
import { reservations } from '../stock/reservations';
import { StockService } from '../stock/stock';
import { repeatedProduct, saleActions, SaleAction, saleBlock, saleStatusNames } from './rules';

export const saleBody = z.object({
  customerName: nameField,
  customerContact: optionalText(160),
  notes: optionalText(500),
  ...saleFields,
  /** Quantities are in the product's base unit, the one its balance uses. */
  items: z.array(z.object({ productId: idField, quantity: positive, salePrice: positive })).min(1, 'Inclua ao menos um produto').max(100),
  /** On an edit, the version the form opened, so an older form never overwrites a newer change. */
  updatedAt: z.iso.datetime().optional(),
});
type SaleData = z.infer<typeof saleBody>;

const filterField = <T extends z.ZodType>(field: T) => z.preprocess(value => value === '' ? undefined : value, field.optional());
const listFields = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  sort: sortField(['number', 'customer', 'status', 'createdAt'] as const).optional(),
  status: listFilter(z.enum(SaleStatus)),
  from: filterField(z.iso.date()), to: filterField(z.iso.date()), search: filterField(z.string().trim().max(120)),
}).refine(({ from, to }) => !from || !to || from <= to, 'O início do período não pode ser depois do fim');
type SaleList = z.infer<typeof listFields>;
const salePageSize = 50;

const saleProduct = { select: { id: true, sku: true, name: true, active: true, currentCost: true, ...productInclude } } as const;
const saleInclude = {
  paymentMethod: true, user: { select: { name: true } },
  items: { orderBy: { productId: 'asc' }, include: { product: saleProduct } },
} as const;
type LoadedSale = Prisma.SaleGetPayload<{ include: typeof saleInclude }>;

/** A draft follows the payment method; concluding freezes the fee in the sale. */
const saleFee = (sale: LoadedSale) => sale.feePercent ?? sale.paymentMethod?.feePercent ?? new Prisma.Decimal(0);
/** A draft is valued at today's average; a concluded sale keeps the cost frozen when it left stock. */
const itemCost = (sale: LoadedSale, item: LoadedSale['items'][number]) => (sale.status === 'DONE' ? item.unitCost : item.product.currentCost) ?? new Prisma.Decimal(0);

function presentSale(sale: LoadedSale, seeCosts: boolean) {
  const values = orderSale(sale.items, sale.discountPercent, saleFee(sale))!;
  const cost = sumValues(sale.items.map(item => item.quantity.times(itemCost(sale, item)))).toDecimalPlaces(12);
  return {
    id: sale.id, number: sale.number, status: sale.status, statusName: saleStatusNames[sale.status],
    customerName: sale.customerName, customerContact: sale.customerContact, notes: sale.notes,
    discountPercent: sale.discountPercent, paymentMethodId: sale.paymentMethodId, paymentName: sale.paymentMethod?.name ?? null,
    feePercent: saleFee(sale), customFee: sale.feePercent !== null,
    createdAt: sale.createdAt, updatedAt: sale.updatedAt, concludedAt: sale.concludedAt, userName: sale.user.name,
    items: sale.items.map(item => ({
      productId: item.productId, sku: item.product.sku, name: item.product.name, symbol: symbolOf(item.product),
      quantity: item.quantity, salePrice: item.salePrice, ...(seeCosts ? { unitCost: itemCost(sale, item) } : {}),
    })),
    ...values,
    ...(seeCosts ? { cost, result: saleResult(values, cost) } : {}),
    actions: saleActions(sale.status),
  };
}

/** Readable values for the audit, so a change shows what the user saw. */
const saleAudit = (sale: LoadedSale) => ({
  Cliente: sale.customerName, Contato: sale.customerContact, Observações: sale.notes,
  Produtos: sale.items.map(item => item.product.sku + ' × ' + item.quantity.toFixed() + ' · preço ' + item.salePrice.toFixed()).sort(),
  'Desconto (%)': sale.discountPercent.toFixed(), 'Forma de pagamento': sale.paymentMethod?.name ?? null, 'Taxa (%)': sale.feePercent?.toFixed() ?? null,
});

function saleWhere({ status, from, to }: SaleList, found: { text: string; number: number | null; productIds: string[] } | null): Prisma.SaleWhereInput {
  const created = dayRange(from, to);
  return {
    ...(status ? { status: { in: status } } : {}), ...(created ? { createdAt: created } : {}),
    ...(found ? { OR: [
      { customerName: { contains: found.text, mode: 'insensitive' } },
      { items: { some: { productId: { in: found.productIds } } } },
      ...(found.number === null ? [] : [{ number: found.number }]),
    ] } : {}),
  };
}

const saleOrder = (sort: SaleList['sort']): Prisma.SaleOrderByWithRelationInput[] => {
  if (!sort) return [{ number: 'desc' }];
  const key = { number: 'number', customer: 'customerName', status: 'status', createdAt: 'createdAt' }[sort.key];
  return [{ [key]: sort.direction }, { number: 'desc' }];
};

@Injectable()
export class SaleService {
  constructor(@Inject(Database) private db: Database, @Inject(StockService) private stock: StockService) {}

  async overview(filters: SaleList, seeCosts: boolean) {
    const { page, sort } = filters;
    const term = filters.search ? orderSearch(filters.search) : null;
    const where = saleWhere(filters, term && { text: filters.search!, number: term.number, productIds: await matchingProductIds(this.db, term.pattern) });
    const [sales, total, paymentMethods, products, reserved] = await Promise.all([
      this.db.sale.findMany({ where, include: saleInclude, orderBy: saleOrder(sort), skip: (page - 1) * salePageSize, take: salePageSize }),
      this.db.sale.count({ where }),
      this.db.paymentMethod.findMany({ where: { active: true }, select: { id: true, name: true, feePercent: true }, orderBy: { name: 'asc' } }),
      // Anything active with a balance may be sold. The form shows how much of it is free.
      this.db.product.findMany({
        where: { active: true, quantity: { gt: 0 } }, orderBy: { sku: 'asc' },
        select: { id: true, sku: true, name: true, quantity: true, salePrice: true, ...(seeCosts ? { currentCost: true } : {}), ...productInclude },
      }),
      reservations(this.db),
    ]);
    return {
      page, pageSize: salePageSize, total, paymentMethods,
      sales: sales.map(sale => presentSale(sale, seeCosts)),
      products: products.map(({ unit, ...product }) => ({
        ...product, symbol: symbolOf({ unit }), free: Prisma.Decimal.max(0, product.quantity.minus(reserved(product.id))),
      })),
    };
  }

  private async load(tx: Prisma.TransactionClient, id: string, action: SaleAction) {
    const sale = await tx.sale.findUnique({ where: { id }, include: saleInclude });
    if (!sale) throw new NotFoundException('Venda não encontrada.');
    auditContext({ Venda: '#' + sale.number });
    const block = saleBlock(sale.status, action);
    if (block) throw new ConflictException(block);
    return sale;
  }

  /** Checks the products and the free balance. On an edit, what this draft already holds counts as free for it. */
  private async requireItems(tx: Prisma.TransactionClient, items: SaleData['items'], saleId?: string) {
    const repeated = repeatedProduct(items);
    if (repeated) throw new BadRequestException('Cada produto entra uma vez na venda.');
    const products = await tx.product.findMany({ where: { id: { in: items.map(item => item.productId) } }, select: { id: true, sku: true, active: true, quantity: true } });
    const held = await reservations(tx, { productIds: products.map(product => product.id), exceptSaleId: saleId });
    for (const item of items) {
      const product = products.find(row => row.id === item.productId);
      if (!product) throw new NotFoundException('Produto não encontrado.');
      if (!product.active) throw new ConflictException('O produto ' + product.sku + ' está inativo.');
      const free = product.quantity.minus(held(product.id));
      if (free.lt(item.quantity)) {
        throw new ConflictException('O saldo livre de ' + product.sku + ' é ' + Prisma.Decimal.max(0, free).toFixed() + ', menos que as ' + item.quantity.toFixed() + ' da venda.');
      }
    }
  }

  /** An inactive method leaves the lists, but a draft that already uses it may keep it. */
  private async requirePayment(tx: Prisma.TransactionClient, id: string | null | undefined, currentId: string | null = null) {
    if (!id) return;
    const method = await tx.paymentMethod.findUnique({ where: { id } });
    if (!method) throw new NotFoundException('Forma de pagamento não encontrada.');
    if (!method.active && id !== currentId) throw new ConflictException('Escolha uma forma de pagamento ativa.');
  }

  private values(data: SaleData, current?: LoadedSale) {
    return {
      customerName: data.customerName, customerContact: data.customerContact, notes: data.notes,
      discountPercent: data.discountPercent ?? current?.discountPercent ?? 0,
      paymentMethodId: data.paymentMethodId === undefined ? current?.paymentMethodId ?? null : data.paymentMethodId,
      feePercent: data.feePercent === undefined ? current?.feePercent ?? null : data.feePercent,
    };
  }

  create(data: SaleData, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      await this.requireItems(tx, data.items);
      await this.requirePayment(tx, data.paymentMethodId);
      const sale = await tx.sale.create({
        data: { ...this.values(data), userId, items: { create: data.items } }, include: saleInclude,
      });
      auditContext({ Venda: '#' + sale.number });
      auditChange(null, saleAudit(sale));
      return presentSale(sale, seeCosts);
    });
  }

  update(id: string, data: SaleData, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const before = await this.load(tx, id, 'edit');
      if (data.updatedAt && new Date(data.updatedAt).getTime() !== before.updatedAt.getTime()) {
        throw new ConflictException('Esta venda foi alterada depois que você a abriu. Abra-a de novo para editar.');
      }
      await this.requireItems(tx, data.items, id);
      await this.requirePayment(tx, data.paymentMethodId, before.paymentMethodId);
      await tx.saleItem.deleteMany({ where: { saleId: id } });
      const sale = await tx.sale.update({
        where: { id }, data: { ...this.values(data, before), items: { create: data.items } }, include: saleInclude,
      });
      auditChange(saleAudit(before), saleAudit(sale));
      return presentSale(sale, seeCosts);
    });
  }

  /** Takes every piece out of stock at once, freezing today's average as the cost of the sale. The average itself does not change. */
  conclude(id: string, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const sale = await this.load(tx, id, 'conclude');
      const reason = 'Venda #' + sale.number;
      for (const item of sale.items) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        await this.stock.record(tx, product, item.quantity.neg(), 'SALE_OUT', userId, reason, product.currentCost, undefined, undefined, id);
        await tx.saleItem.update({ where: { saleId_productId: { saleId: id, productId: item.productId } }, data: { unitCost: product.currentCost } });
      }
      const concluded = await tx.sale.update({ where: { id }, data: { status: 'DONE', concludedAt: new Date(), feePercent: saleFee(sale) }, include: saleInclude });
      auditChange({ Situação: saleStatusNames.DRAFT }, { Situação: saleStatusNames.DONE });
      return presentSale(concluded, seeCosts);
    });
  }

  /** A draft never touched the stock, so it simply goes away and releases what it held. */
  remove(id: string) {
    return serial(this.db, async tx => {
      const sale = await this.load(tx, id, 'delete');
      await tx.sale.delete({ where: { id } });
      auditChange(saleAudit(sale), null);
      return { id };
    });
  }
}

const seesCosts = (request: Authenticated) => canAccess(request.identity.permissions, 'stock:view');

@Controller('sales')
export class SaleController {
  constructor(@Inject(SaleService) private sales: SaleService) {}

  @Require('sales:view')
  @Get()
  overview(@Req() request: Authenticated, @Query() query: unknown) { return this.sales.overview(parse(listFields, query), seesCosts(request)); }

  @Require('sales:operate')
  @Audit('Criar venda')
  @Post()
  create(@Req() request: Authenticated, @Body() body: unknown) {
    return this.sales.create(parse(saleBody, body), request.identity.id, seesCosts(request));
  }

  @Require('sales:operate')
  @Audit('Editar venda')
  @Patch(':id')
  update(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.sales.update(parse(idField, id), parse(saleBody, body), seesCosts(request));
  }

  @Require('sales:operate')
  @Audit('Concluir venda')
  @Post(':id/conclude')
  @HttpCode(200)
  conclude(@Req() request: Authenticated, @Param('id') id: string) {
    return this.sales.conclude(parse(idField, id), request.identity.id, seesCosts(request));
  }

  @Require('sales:operate')
  @Audit('Excluir venda')
  @Delete(':id')
  remove(@Param('id') id: string) { return this.sales.remove(parse(idField, id)); }
}
