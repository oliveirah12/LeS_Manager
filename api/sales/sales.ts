import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Inject, Injectable, NotFoundException, Param, Patch, Post, Query, Req,
} from '@nestjs/common';
import { Prisma, SaleStatus } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { canAccess } from '../access/security';
import { Audit, auditChange, auditContext } from '../audit/recorder';
import { productInclude } from '../catalog/catalog';
import { FileService, inlineImage } from '../files/files';
import { matchingProductIds, orderSearch } from '../production/order-search';
import { saleFields, saleResult } from '../production/sale';
import { CompanyService, blankToNull, optionalText } from '../registrations/company';
import { resolveCustomer } from '../customers/resolve';
import { customerCopy, formatDocument, saleCustomerFields } from '../customers/rules';
import { Database, dayRange, idField, listFilter, nameField, parse, positive, serial, sortField, storedDecimal, symbolOf } from '../shared';
import { sumValues } from '../stock/cost';
import { reservations } from '../stock/reservations';
import { StockService } from '../stock/stock';
import { repeatedProduct, saleActions, SaleAction, saleBlock, saleStatusNames } from './rules';
import { brazilToday, centsField, dayField, dayOf, installmentLabel, planBlock, storedDay, titleState } from '../receivables/rules';
import { costSelect, itemCost, kitLineCost, orderOpen, saleCost, saleFee, saleTotals, saleValues } from './cost';
import { deliver } from './delivery';
import { openTitles, reverseTitles } from '../receivables/titles';

export const saleBody = z.object({
  /** Optional only with a registered customer, whose name fills it. */
  customerName: nameField.optional(),
  /** The copy of the customer kept by the sale. A field left out comes from the registered customer; null clears it. */
  ...saleCustomerFields,
  notes: optionalText(500),
  /** Payment conditions shown to the customer, such as "50% na aprovação e 50% na entrega". */
  paymentTerms: z.preprocess(blankToNull, z.string().trim().max(500, 'Use até 500 caracteres').nullable()).optional(),
  ...saleFields,
  /** Amounts charged on top of the items, such as freight. Left out on an edit, they stay. */
  charges: z.array(z.object({ title: nameField, value: positive })).max(20).optional(),
  /** Quantities are in the product's base unit, the one its balance uses. */
  items: z.array(z.object({ productId: idField, quantity: positive, salePrice: positive })).max(100).default([]),
  /** Whole kits. Each one takes its components out of stock. */
  kits: z.array(z.object({ kitId: idField, quantity: positive.refine(value => value.isInteger(), 'Informe a quantidade inteira de kits'), salePrice: positive })).max(50).default([]),
  /** The installments the customer will pay. Left out on an edit, they stay; empty means one installment on the conclusion. */
  installments: z.array(z.object({ dueDate: dayField, amount: centsField })).max(60).optional(),
  /** On an edit, the version the form opened, so an older form never overwrites a newer change. */
  updatedAt: z.iso.datetime().optional(),
}).refine(data => data.items.length + data.kits.length > 0, 'Inclua ao menos um produto ou kit')
  .refine(data => data.customerName || data.customerId, { path: ['customerName'], message: 'Informe o nome do cliente ou escolha um cliente cadastrado' });
/**
 * What creates or edits a sale, from the panel or from an approved quote. Every customer field, the payment terms and the
 * charges are optional: with a `customerId` alone, the copy of the customer comes from the register.
 */
export type SaleData = z.infer<typeof saleBody>;
/** The charges to save, or undefined to keep the stored ones. */
const charges = (data: SaleData) => data.charges?.map(charge => ({ title: charge.title, value: storedDecimal(charge.value) }));
/** The installments received on the conclusion, by number, with the sale's payment method. */
const concludeBody = z.object({
  receive: z.array(z.number().int().min(1).max(60)).max(60).default([]),
  receivedAt: dayField.refine(day => day <= brazilToday(), 'A data do recebimento não pode estar no futuro').optional(),
});
const cancelBody = z.object({
  reason: z.string().trim().min(3, 'Informe o motivo do cancelamento').max(300),
  /** Undoes the receipts together with the sale, after the panel showed them. */
  reverseReceipts: z.boolean().default(false),
});

const filterField = <T extends z.ZodType>(field: T) => z.preprocess(value => value === '' ? undefined : value, field.optional());
const listFields = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  sort: sortField(['number', 'customer', 'status', 'createdAt'] as const).optional(),
  status: listFilter(z.enum(SaleStatus)),
  from: filterField(z.iso.date()), to: filterField(z.iso.date()), search: filterField(z.string().trim().max(120)),
}).refine(({ from, to }) => !from || !to || from <= to, 'O início do período não pode ser depois do fim');
type SaleList = z.infer<typeof listFields>;
/** The days the sales were concluded. Either end may stay open. */
const periodFields = z.object({ from: filterField(z.iso.date()), to: filterField(z.iso.date()) })
  .refine(({ from, to }) => !from || !to || from <= to, 'O início do período não pode ser depois do fim');
const salePageSize = 50;

const saleProduct = { select: { id: true, sku: true, name: true, active: true, currentCost: true, imageFileId: true, ...productInclude } } as const;
const saleInclude = {
  paymentMethod: true, user: { select: { name: true } }, canceledBy: { select: { name: true } },
  installments: { orderBy: [{ number: 'asc' }, { sub: 'asc' }] as Prisma.SaleInstallmentOrderByWithRelationInput[], include: { paymentMethod: { select: { name: true } }, receivedBy: { select: { name: true } } } },
  quote: { select: { id: true, number: true } },
  customer: { select: { id: true, name: true, active: true } },
  charges: { orderBy: { title: 'asc' } },
  productionOrder: { select: {
    id: true, number: true, status: true, items: { select: { productId: true, good: true, fromStock: true, totalCost: true, stockUnitCost: true } },
  } },
  items: { orderBy: { productId: 'asc' }, include: { product: saleProduct } },
  kits: {
    orderBy: { kitId: 'asc' },
    include: { kit: { select: { sku: true, name: true } }, components: { orderBy: { productId: 'asc' }, include: { product: saleProduct } } },
  },
} as const;
type LoadedSale = Prisma.SaleGetPayload<{ include: typeof saleInclude }>;

/** What a line adds before the discount, exact, so documents never multiply floating-point numbers. */
const lineTotal = (line: { quantity: Prisma.Decimal; salePrice: Prisma.Decimal }) => line.quantity.times(line.salePrice).toDecimalPlaces(12);
const progress = (sale: LoadedSale) => ({ orderOpen: orderOpen(sale), waiting: sale.status === 'DONE' && !sale.deliveredAt });
function presentSale(sale: LoadedSale, viewsCosts: boolean) {
  // The cost of pieces still being made is only known when their order ends, and a sale canceled before delivering never had one.
  const seeCosts = viewsCosts && !orderOpen(sale) && (sale.status !== 'CANCELED' || sale.deliveredAt !== null);
  const values = saleValues(sale);
  const cost = saleCost(sale);
  return {
    id: sale.id, number: sale.number, status: sale.status, statusName: saleStatusNames[sale.status],
    customerId: sale.customerId, customerName: sale.customerName, customerContact: sale.customerContact, customerDocument: sale.customerDocument,
    customerEmail: sale.customerEmail, customerAddress: sale.customerAddress, customerDistrict: sale.customerDistrict, customerZipCode: sale.customerZipCode,
    customerCity: sale.customerCity, customerState: sale.customerState, customerActive: sale.customer?.active ?? null,
    notes: sale.notes, paymentTerms: sale.paymentTerms,
    charges: sale.charges.map(charge => ({ id: charge.id, title: charge.title, value: charge.value })),
    discountPercent: sale.discountPercent, paymentMethodId: sale.paymentMethodId, paymentName: sale.paymentMethod?.name ?? null,
    feePercent: saleFee(sale), customFee: sale.feePercent !== null,
    createdAt: sale.createdAt, updatedAt: sale.updatedAt, concludedAt: sale.concludedAt, userName: sale.user.name,
    canceledAt: sale.canceledAt, cancelReason: sale.cancelReason, canceledByName: sale.canceledBy?.name ?? null,
    quote: sale.quote, order: sale.productionOrder && { id: sale.productionOrder.id, number: sale.productionOrder.number, status: sale.productionOrder.status },
    deliveredAt: sale.deliveredAt, waitingDelivery: progress(sale).waiting,
    items: sale.items.map(item => ({
      productId: item.productId, sku: item.product.sku, name: item.product.name, symbol: symbolOf(item.product), imageFileId: item.product.imageFileId,
      quantity: item.quantity, short: item.short, salePrice: item.salePrice, total: lineTotal(item), ...(seeCosts ? { unitCost: (itemCost(sale, item) ?? new Prisma.Decimal(0)).toDecimalPlaces(12) } : {}),
    })),
    kits: sale.kits.map(kit => ({
      kitId: kit.kitId, sku: kit.kit.sku, name: kit.kit.name, quantity: kit.quantity, salePrice: kit.salePrice, total: lineTotal(kit), ...(seeCosts ? { unitCost: kitLineCost(sale, kit).div(kit.quantity).toDecimalPlaces(12) } : {}),
      components: kit.components.map(part => ({ productId: part.productId, sku: part.product.sku, symbol: symbolOf(part.product), quantity: part.quantity })),
    })),
    ...values,
    installments: sale.installments.map(row => ({
      id: row.id, label: installmentLabel(row), number: row.number, sub: row.sub, dueDate: dayOf(row.dueDate), amount: row.amount,
      receivedAt: row.receivedAt && dayOf(row.receivedAt), receivedAmount: row.receivedAmount, paymentName: row.paymentMethod?.name ?? null,
      receivedByName: row.receivedBy?.name ?? null, bankDate: row.bankDate, state: sale.status === 'DONE' ? titleState(row, brazilToday()) : null,
    })),
    received: sumValues(sale.installments.map(row => row.receivedAmount ?? new Prisma.Decimal(0))),
    ...(seeCosts ? { cost, result: saleResult(values, cost) } : {}),
    actions: saleActions(sale.status, progress(sale)),
  };
}

/** Readable values for the audit, so a change shows what the user saw. */
const saleAudit = (sale: LoadedSale) => ({
  Cliente: sale.customerName, 'Cliente cadastrado': sale.customer?.name ?? null, Contato: sale.customerContact,
  'CPF/CNPJ': sale.customerDocument && formatDocument(sale.customerDocument), 'E-mail': sale.customerEmail,
  Endereço: [sale.customerAddress, sale.customerDistrict, sale.customerZipCode, sale.customerCity, sale.customerState].filter(Boolean).join(' · ') || null,
  Observações: sale.notes, 'Condições de pagamento': sale.paymentTerms, 'Ordem de produção': sale.productionOrder?.number ?? null,
  'Despesas cobradas': sale.charges.map(charge => charge.title + ': ' + charge.value.toFixed()),
  Produtos: sale.items.map(item => item.product.sku + ' × ' + item.quantity.toFixed() + ' · preço ' + item.salePrice.toFixed()).sort(),
  Kits: sale.kits.map(kit => kit.kit.sku + ' × ' + kit.quantity.toFixed() + ' · preço ' + kit.salePrice.toFixed()
    + ' (' + kit.components.map(part => part.product.sku + ' × ' + part.quantity.toFixed()).join(', ') + ')').sort(),
  Parcelas: sale.installments.map(row => installmentLabel(row) + ': ' + dayOf(row.dueDate) + ' · ' + row.amount.toFixed(2)),
  'Desconto (%)': sale.discountPercent.toFixed(), 'Forma de pagamento': sale.paymentMethod?.name ?? null, 'Taxa (%)': sale.feePercent?.toFixed() ?? null,
});

function saleWhere({ status, from, to }: SaleList, found: { text: string; number: number | null; productIds: string[] } | null): Prisma.SaleWhereInput {
  const created = dayRange(from, to);
  return {
    ...(status ? { status: { in: status } } : {}), ...(created ? { createdAt: created } : {}),
    ...(found ? { OR: [
      { customerName: { contains: found.text, mode: 'insensitive' } },
      { customerDocument: { contains: found.text.replace(/[.\-/\s]/g, '').toUpperCase() || found.text } },
      { items: { some: { productId: { in: found.productIds } } } },
      { kits: { some: { components: { some: { productId: { in: found.productIds } } } } } },
      { kits: { some: { kit: { OR: [{ sku: { contains: found.text, mode: 'insensitive' } }, { name: { contains: found.text, mode: 'insensitive' } }] } } } },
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
  constructor(
    @Inject(Database) private db: Database, @Inject(StockService) private stock: StockService, @Inject(CompanyService) private company: CompanyService,
    @Inject(FileService) private files: FileService,
  ) {}

  /** Only the picture of a product some sale carries, so sales:view does not open the whole catalog. */
  async productImage(productId: string) {
    if (!await this.db.saleItem.count({ where: { productId } })) throw new NotFoundException('Imagem não encontrada.');
    return this.files.openProductImage(productId);
  }

  /** What was sold in the period, by the day each sale was concluded. Drafts and canceled sales stay out. */
  async totals({ from, to }: z.infer<typeof periodFields>, seeCosts: boolean) {
    const concludedAt = dayRange(from, to);
    return saleTotals(await this.db.sale.findMany({ where: { status: 'DONE', ...(concludedAt ? { concludedAt } : {}) }, select: costSelect }), seeCosts);
  }

  /** The letterhead for the customer's receipt. Reading it needs sales:view, not access to the company settings. */
  async letterhead() {
    const { name, tagline, contact, footer, logoFileId } = await this.company.get();
    return { name, tagline, contact, footer, logoFileId };
  }
  logo() { return this.company.openLogo(); }

  async overview(filters: SaleList, seeCosts: boolean) {
    const { page, sort } = filters;
    const term = filters.search ? orderSearch(filters.search) : null;
    const where = saleWhere(filters, term && { text: filters.search!, number: term.number, productIds: await matchingProductIds(this.db, term.pattern) });
    const [sales, total, paymentMethods, products, kits, reserved] = await Promise.all([
      this.db.sale.findMany({ where, include: saleInclude, orderBy: saleOrder(sort), skip: (page - 1) * salePageSize, take: salePageSize }),
      this.db.sale.count({ where }),
      this.db.paymentMethod.findMany({ where: { active: true }, select: { id: true, name: true, feePercent: true }, orderBy: { name: 'asc' } }),
      // Anything active with a balance may be sold. The form shows how much of it is free.
      this.db.product.findMany({
        where: { active: true, quantity: { gt: 0 } }, orderBy: { sku: 'asc' },
        select: { id: true, sku: true, name: true, quantity: true, salePrice: true, ...(seeCosts ? { currentCost: true } : {}), ...productInclude },
      }),
      this.db.kit.findMany({
        where: { active: true, components: { some: {} } }, orderBy: { sku: 'asc' },
        include: { components: { orderBy: { productId: 'asc' }, include: { product: { select: { id: true, sku: true, active: true, quantity: true, currentCost: true, ...productInclude } } } } },
      }),
      reservations(this.db),
    ]);
    const free = (product: { id: string; quantity: Prisma.Decimal }) => Prisma.Decimal.max(0, product.quantity.minus(reserved(product.id)));
    return {
      page, pageSize: salePageSize, total, paymentMethods,
      sales: sales.map(sale => presentSale(sale, seeCosts)),
      products: products.map(({ unit, ...product }) => ({
        ...product, symbol: symbolOf({ unit }), free: free(product),
      })),
      // A kit is offered while all its components are active. `free` is how many whole kits the free balance forms.
      kits: kits.filter(kit => kit.components.every(part => part.product.active)).map(kit => ({
        id: kit.id, sku: kit.sku, name: kit.name,
        free: Prisma.Decimal.min(...kit.components.map(part => free(part.product).div(part.quantity).floor())),
        components: kit.components.map(part => ({ productId: part.productId, sku: part.product.sku, symbol: symbolOf(part.product), quantity: part.quantity })),
        ...(seeCosts ? { currentCost: sumValues(kit.components.map(part => part.quantity.times(part.product.currentCost ?? 0))).toDecimalPlaces(12) } : {}),
      })),
    };
  }

  private async load(tx: Prisma.TransactionClient, id: string, action: SaleAction) {
    const sale = await tx.sale.findUnique({ where: { id }, include: saleInclude });
    if (!sale) throw new NotFoundException('Venda não encontrada.');
    auditContext({ Venda: '#' + sale.number });
    const block = saleBlock(sale.status, action, progress(sale));
    if (block) throw new ConflictException(block);
    return sale;
  }

  /**
   * Checks the products, the kits and the free balance, adding up what a product takes directly and inside kits.
   * On an edit, what this draft already holds counts as free for it. Returns the kits with their components frozen:
   * a kit the draft already had keeps the composition it was saved with, even if the kit changed or was inactivated since.
   */
  private async requireLines(tx: Prisma.TransactionClient, data: SaleData, current?: LoadedSale) {
    if (repeatedProduct(data.items)) throw new BadRequestException('Cada produto entra uma vez na venda.');
    if (repeatedProduct(data.kits.map(kit => ({ productId: kit.kitId })))) throw new BadRequestException('Cada kit entra uma vez na venda.');
    const kits = await tx.kit.findMany({ where: { id: { in: data.kits.map(kit => kit.kitId) } }, include: { components: { orderBy: { productId: 'asc' } } } });
    const needed = new Map<string, Prisma.Decimal>();
    const need = (productId: string, quantity: Prisma.Decimal) => needed.set(productId, (needed.get(productId) ?? new Prisma.Decimal(0)).plus(quantity));
    for (const item of data.items) need(item.productId, item.quantity);
    const frozen = data.kits.map(line => {
      const kept = current?.kits.find(row => row.kitId === line.kitId);
      if (kept) {
        const components = kept.components.map(part => ({ productId: part.productId, quantity: storedDecimal(part.quantity.div(kept.quantity).times(line.quantity).toDecimalPlaces(12)) }));
        for (const part of components) need(part.productId, part.quantity);
        return { ...line, components: { create: components } };
      }
      const kit = kits.find(row => row.id === line.kitId);
      if (!kit) throw new NotFoundException('Kit não encontrado.');
      if (!kit.active) throw new ConflictException('O kit ' + kit.sku + ' está inativo.');
      if (!kit.components.length) throw new ConflictException('O kit ' + kit.sku + ' não tem componentes.');
      const components = kit.components.map(part => ({ productId: part.productId, quantity: storedDecimal(part.quantity.times(line.quantity)) }));
      for (const part of components) need(part.productId, part.quantity);
      return { ...line, components: { create: components } };
    });
    const products = await tx.product.findMany({ where: { id: { in: [...needed.keys()] } }, select: { id: true, sku: true, active: true, quantity: true } });
    const held = await reservations(tx, { productIds: products.map(product => product.id), exceptSaleId: current?.id });
    for (const [productId, quantity] of needed) {
      const product = products.find(row => row.id === productId);
      if (!product) throw new NotFoundException('Produto não encontrado.');
      if (!product.active) throw new ConflictException('O produto ' + product.sku + ' está inativo.');
      const free = product.quantity.minus(held(product.id));
      if (free.lt(quantity)) {
        throw new ConflictException('O saldo livre de ' + product.sku + ' é ' + Prisma.Decimal.max(0, free).toFixed() + ', menos que as ' + quantity.toFixed() + ' que a venda pede.');
      }
    }
    return frozen;
  }

  /** An inactive method leaves the lists, but a draft that already uses it may keep it. */
  private async requirePayment(tx: Prisma.TransactionClient, id: string | null | undefined, currentId: string | null = null) {
    if (!id) return;
    const method = await tx.paymentMethod.findUnique({ where: { id } });
    if (!method) throw new NotFoundException('Forma de pagamento não encontrada.');
    if (!method.active && id !== currentId) throw new ConflictException('Escolha uma forma de pagamento ativa.');
  }

  /**
   * The customer's copy in the sale. A registered customer must be active, unless the draft already had it; each field
   * left out comes from the register.
   */
  /**
   * The customer by the shared rule, and the rest of the invoice copy from the same register. `currentId` is the customer
   * the sale, or the quote it comes from, already has: an inactive one stays allowed there.
   */
  private async customer(tx: Prisma.TransactionClient, data: SaleData, currentId: string | null, current?: LoadedSale) {
    const resolved = await resolveCustomer(tx, {
      customerId: data.customerId === undefined ? current?.customerId ?? null : data.customerId,
      customerName: data.customerName, customerContact: data.customerContact,
    }, currentId);
    return {
      ...customerCopy(data, resolved.customer && { ...resolved.customer, name: resolved.customerName }),
      customerId: resolved.customerId, customerName: resolved.customerName, customerContact: resolved.customerContact,
    };
  }

  private values(data: SaleData, current?: LoadedSale) {
    return {
      notes: data.notes, paymentTerms: data.paymentTerms === undefined ? current?.paymentTerms ?? null : data.paymentTerms,
      discountPercent: data.discountPercent ?? current?.discountPercent ?? 0,
      paymentMethodId: data.paymentMethodId === undefined ? current?.paymentMethodId ?? null : data.paymentMethodId,
      feePercent: data.feePercent === undefined ? current?.feePercent ?? null : data.feePercent,
    };
  }

  /** Replaces the plan when one is sent, and checks that the plan in place still adds up to the total. */
  private async plan(tx: Prisma.TransactionClient, sale: LoadedSale, installments: SaleData['installments']) {
    if (installments) {
      await tx.saleInstallment.deleteMany({ where: { saleId: sale.id } });
      await tx.saleInstallment.createMany({
        data: installments.map((row, index) => ({ saleId: sale.id, number: index + 1, dueDate: storedDay(row.dueDate), amount: row.amount })),
      });
    }
    const loaded = await tx.sale.findUniqueOrThrow({ where: { id: sale.id }, include: saleInclude });
    const block = planBlock(saleValues(loaded).total, loaded.installments);
    if (block) throw new BadRequestException(block + ' Ajuste as parcelas.');
    return loaded;
  }

  /**
   * Opens a draft inside the caller's transaction, so an approved quote and its sale are saved together or not at all.
   * The pieces of a sale made to order are held by the order, so only the others need a free balance.
   * `currentCustomerId` is the customer the quote or the order already has: inactivated since, it still gets its sale.
   */
  async createIn(tx: Prisma.TransactionClient, data: SaleData, userId: string, productionOrderId: string | null = null, currentCustomerId: string | null = null) {
    const kits = productionOrderId ? [] : await this.requireLines(tx, data);
    await this.requirePayment(tx, data.paymentMethodId);
    const sale = await this.plan(tx, await tx.sale.create({
      data: {
        ...this.values(data), ...await this.customer(tx, data, currentCustomerId), userId, productionOrderId,
        items: { create: data.items }, kits: { create: kits }, charges: { create: charges(data) ?? [] },
      },
      include: saleInclude,
    }), data.installments);
    auditContext({ Venda: '#' + sale.number });
    return sale;
  }

  create(data: SaleData, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const sale = await this.createIn(tx, data, userId);
      auditChange(null, saleAudit(sale));
      return presentSale(sale, seeCosts);
    });
  }

  /** While the order is open the sale follows its products and quantities, and only prices and conditions change here. */
  private requireOrderLines(sale: LoadedSale, data: SaleData) {
    const same = !data.kits.length && data.items.length === sale.items.length
      && data.items.every(item => sale.items.find(row => row.productId === item.productId)?.quantity.eq(item.quantity));
    if (!same) throw new ConflictException('Os produtos e as quantidades desta venda seguem a ordem de produção #' + sale.productionOrder!.number + '. Altere-os na ordem.');
    return [];
  }

  update(id: string, data: SaleData, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const before = await this.load(tx, id, 'edit');
      if (data.updatedAt && new Date(data.updatedAt).getTime() !== before.updatedAt.getTime()) {
        throw new ConflictException('Esta venda foi alterada depois que você a abriu. Abra-a de novo para editar.');
      }
      const kits = orderOpen(before) ? this.requireOrderLines(before, data) : await this.requireLines(tx, data, before);
      await this.requirePayment(tx, data.paymentMethodId, before.paymentMethodId);
      await tx.saleItem.deleteMany({ where: { saleId: id } });
      await tx.saleKit.deleteMany({ where: { saleId: id } });
      const charged = charges(data);
      const sale = await this.plan(tx, await tx.sale.update({
        where: { id },
        data: {
          ...this.values(data, before), ...await this.customer(tx, data, before.customerId, before), items: { create: data.items }, kits: { create: kits },
          ...(charged ? { charges: { deleteMany: {}, create: charged } } : {}),
          // Reviewed against the stock, a sale whose order was canceled is an ordinary draft from here on.
          ...(before.productionOrder?.status === 'CANCELED' ? { productionOrderId: null } : {}),
        },
        include: saleInclude,
      }), data.installments);
      auditChange(saleAudit(before), saleAudit(sale));
      return presentSale(sale, seeCosts);
    });
  }

  /**
   * Takes every piece out of stock at once, freezing today's average as the cost of the sale. The average itself does not change.
   * The plan becomes the titles to receive, or a single one due today, and the chosen installments are received in full.
   * While the order of the sale is open only the titles open, and the pieces leave when the order ends.
   */
  conclude(id: string, data: z.infer<typeof concludeBody>, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const sale = await this.load(tx, id, 'conclude');
      const today = brazilToday();
      const total = saleValues(sale).total;
      const block = planBlock(total, sale.installments);
      if (block) throw new ConflictException(block + ' Edite a venda.');
      const received = await openTitles(tx, { sale, total, today, receive: data.receive, receivedAt: data.receivedAt ?? today, userId });
      if (received.length) auditContext({ 'Parcelas recebidas': received.map(String) });
      if (orderOpen(sale)) auditContext({ 'Baixa do estoque': 'Quando a ordem #' + sale.productionOrder!.number + ' terminar' });
      else await deliver(tx, this.stock, sale, userId);
      const concluded = await tx.sale.update({ where: { id }, data: { status: 'DONE', concludedAt: new Date(), feePercent: saleFee(sale) }, include: saleInclude });
      auditChange({ Situação: saleStatusNames.DRAFT }, { Situação: saleStatusNames.DONE });
      return presentSale(concluded, seeCosts);
    });
  }

  /** Takes out the pieces of a sale concluded before its order, once the stock has the ones that were missing. */
  deliver(id: string, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      await deliver(tx, this.stock, await this.load(tx, id, 'deliver'), userId);
      return presentSale(await tx.sale.findUniqueOrThrow({ where: { id }, include: saleInclude }), seeCosts);
    });
  }

  /**
   * Brings every piece back at the cost frozen when it left, without touching the average, as the other non-purchase entries.
   * A sale that never delivered has nothing to bring back.
   * The original outputs stay in the history, and the sale keeps its values as they were.
   */
  cancel(id: string, { reason, reverseReceipts }: z.infer<typeof cancelBody>, userId: string, seeCosts: boolean) {
    auditContext({ Motivo: reason });
    return serial(this.db, async tx => {
      const sale = await this.load(tx, id, 'cancel');
      const received = sale.installments.filter(row => row.receivedAt);
      if (received.length && !reverseReceipts) {
        throw new ConflictException('A venda tem recebimentos nas parcelas ' + received.map(installmentLabel).join(', ') + '. Estorne-os antes de cancelar.');
      }
      // An inactive item receives no movement, so it has to come back to the lists before its pieces do.
      const left = sale.deliveredAt ? sale : { items: [], kits: [] };
      const inactive = [...left.items.map(item => item.product), ...left.kits.flatMap(kit => kit.components.map(part => part.product))].find(product => !product.active);
      if (inactive) throw new ConflictException('O produto ' + inactive.sku + ' está inativo. Reative-o para cancelar a venda.');
      if (received.length) auditContext({ 'Recebimentos estornados': await reverseTitles(tx, id, sale.installments) });
      const label = 'Cancelamento da venda #' + sale.number + ': ' + reason;
      const back = async (productId: string, quantity: Prisma.Decimal, unitCost: Prisma.Decimal | null, kitId?: string) => {
        const product = await tx.product.findUniqueOrThrow({ where: { id: productId } });
        await this.stock.record(tx, product, quantity, 'SALE_RETURN', userId, label, unitCost, kitId, undefined, id);
      };
      for (const item of left.items) await back(item.productId, item.quantity, item.unitCost);
      for (const kit of left.kits) for (const part of kit.components) await back(part.productId, part.quantity, part.unitCost, kit.kitId);
      const canceled = await tx.sale.update({
        where: { id }, data: { status: 'CANCELED', canceledAt: new Date(), cancelReason: reason, canceledById: userId }, include: saleInclude,
      });
      auditChange({ Situação: saleStatusNames.DONE }, { Situação: saleStatusNames.CANCELED });
      return presentSale(canceled, seeCosts);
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

  @Require('sales:view')
  @Get('totals')
  totals(@Req() request: Authenticated, @Query() query: unknown) { return this.sales.totals(parse(periodFields, query), seesCosts(request)); }

  @Require('sales:view')
  @Get('letterhead')
  letterhead() { return this.sales.letterhead(); }

  @Require('sales:view')
  @Get('letterhead/logo')
  @Header('X-Content-Type-Options', 'nosniff')
  async logo() { return inlineImage(await this.sales.logo()); }

  @Require('sales:view')
  @Get('products/:id/image')
  @Header('X-Content-Type-Options', 'nosniff')
  async productImage(@Param('id') id: string) { return inlineImage(await this.sales.productImage(parse(idField, id))); }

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
  conclude(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    const data = parse(concludeBody, body ?? {});
    // Receiving is a finance operation, so only who operates the finance may receive on the conclusion.
    if (data.receive.length && !canAccess(request.identity.permissions, 'finance:operate')) {
      throw new ForbiddenException('Seu perfil não registra recebimentos. Conclua sem receber ou peça o acesso de operação em Financeiro.');
    }
    return this.sales.conclude(parse(idField, id), data, request.identity.id, seesCosts(request));
  }

  @Require('sales:operate')
  @Audit('Dar baixa da venda')
  @Post(':id/deliver')
  @HttpCode(200)
  deliver(@Req() request: Authenticated, @Param('id') id: string) { return this.sales.deliver(parse(idField, id), request.identity.id, seesCosts(request)); }

  /** Canceling puts stock back, so it needs its own permission, which operating sales never grants. */
  @Require('sales:view', 'sales:cancel')
  @Audit('Cancelar venda')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    const data = parse(cancelBody, body);
    if (data.reverseReceipts && !canAccess(request.identity.permissions, 'finance:operate')) {
      throw new ForbiddenException('Seu perfil não estorna recebimentos. Peça o acesso de operação em Financeiro.');
    }
    return this.sales.cancel(parse(idField, id), data, request.identity.id, seesCosts(request));
  }

  @Require('sales:operate')
  @Audit('Excluir venda')
  @Delete(':id')
  remove(@Param('id') id: string) { return this.sales.remove(parse(idField, id)); }
}
