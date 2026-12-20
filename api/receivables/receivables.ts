import { Body, ConflictException, Controller, Get, HttpCode, Inject, Injectable, NotFoundException, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { Audit, auditChange, auditContext } from '../audit/recorder';
import { Database, idField, listFilter, parse, serial } from '../shared';
import {
  brazilToday, centsField, dayField, dayOf, installmentLabel, receiptSplit, storedDay, titleState, TitleState, titleStateNames,
} from './rules';

const filterField = <T extends z.ZodType>(field: T) => z.preprocess(value => value === '' ? undefined : value, field.optional());
const listFields = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  state: listFilter(z.enum(['OPEN', 'OVERDUE', 'RECEIVED'])),
  from: filterField(dayField), to: filterField(dayField), search: filterField(z.string().trim().max(120)),
}).refine(({ from, to }) => !from || !to || from <= to, 'O início do período não pode ser depois do fim');
type TitleList = z.infer<typeof listFields>;
const pageSize = 50;

export const receiptBody = z.object({
  receivedAt: dayField.refine(day => day <= brazilToday(), 'A data do recebimento não pode estar no futuro'),
  amount: centsField,
  paymentMethodId: idField.nullable().optional(),
});
const dueBody = z.object({ dueDate: dayField });

const titleInclude = {
  sale: { select: { id: true, number: true, status: true, customerName: true, paymentMethodId: true, paymentMethod: { select: { name: true } } } },
  paymentMethod: { select: { name: true } }, receivedBy: { select: { name: true } },
} as const;
type LoadedTitle = Prisma.SaleInstallmentGetPayload<{ include: typeof titleInclude }>;

/** The titles of concluded sales: a draft only plans its installments, and a canceled sale owes nothing. */
const concluded = { sale: { status: 'DONE' as const } };

function stateWhere(state: TitleState, today: Date): Prisma.SaleInstallmentWhereInput {
  if (state === 'RECEIVED') return { receivedAt: { not: null } };
  return { receivedAt: null, dueDate: state === 'OVERDUE' ? { lt: today } : { gte: today } };
}

function presentTitle(row: LoadedTitle, today: string) {
  return {
    id: row.id, label: installmentLabel(row), number: row.number, sub: row.sub, dueDate: dayOf(row.dueDate), amount: row.amount,
    receivedAt: row.receivedAt && dayOf(row.receivedAt), receivedAmount: row.receivedAmount, paymentName: row.paymentMethod?.name ?? null,
    receivedByName: row.receivedBy?.name ?? null, state: titleState(row, today), stateName: titleStateNames[titleState(row, today)],
    sale: { id: row.sale.id, number: row.sale.number, customerName: row.sale.customerName, paymentMethodId: row.sale.paymentMethodId, paymentName: row.sale.paymentMethod?.name ?? null },
  };
}

@Injectable()
export class ReceivableService {
  constructor(@Inject(Database) private db: Database) {}

  async list(filters: TitleList) {
    const today = brazilToday();
    const day = storedDay(today);
    const number = filters.search && /^#?\d{1,9}$/.test(filters.search) ? Number(filters.search.replace('#', '')) : null;
    const where: Prisma.SaleInstallmentWhereInput = {
      ...concluded,
      ...(filters.state ? { OR: filters.state.map(state => stateWhere(state, day)) } : {}),
      ...(filters.from || filters.to ? { dueDate: { ...(filters.from ? { gte: storedDay(filters.from) } : {}), ...(filters.to ? { lte: storedDay(filters.to) } : {}) } } : {}),
      ...(filters.search ? { AND: [{ sale: { OR: [{ customerName: { contains: filters.search, mode: 'insensitive' } }, ...(number === null ? [] : [{ number }])] } }] } : {}),
    };
    const [titles, total, open, overdue, paymentMethods] = await Promise.all([
      this.db.saleInstallment.findMany({
        where, include: titleInclude, orderBy: [{ dueDate: 'asc' }, { sale: { number: 'asc' } }, { number: 'asc' }, { sub: 'asc' }],
        skip: (filters.page - 1) * pageSize, take: pageSize,
      }),
      this.db.saleInstallment.count({ where }),
      this.db.saleInstallment.aggregate({ where: { ...concluded, ...stateWhere('OPEN', day) }, _sum: { amount: true }, _count: true }),
      this.db.saleInstallment.aggregate({ where: { ...concluded, ...stateWhere('OVERDUE', day) }, _sum: { amount: true }, _count: true }),
      this.db.paymentMethod.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    ]);
    return {
      page: filters.page, pageSize, total, paymentMethods,
      titles: titles.map(row => presentTitle(row, today)),
      totals: {
        open: { amount: open._sum.amount ?? new Prisma.Decimal(0), count: open._count },
        overdue: { amount: overdue._sum.amount ?? new Prisma.Decimal(0), count: overdue._count },
      },
    };
  }

  private async load(tx: Prisma.TransactionClient, id: string) {
    const title = await tx.saleInstallment.findUnique({ where: { id }, include: titleInclude });
    if (!title) throw new NotFoundException('Parcela não encontrada.');
    auditContext({ Venda: '#' + title.sale.number, Parcela: installmentLabel(title) });
    if (title.sale.status !== 'DONE') throw new ConflictException('Só as parcelas de uma venda concluída podem ser recebidas ou alteradas.');
    return title;
  }

  /** Closes the title with what came in. Less than its value opens the rest as the next sub-installment, due on the same day. */
  receive(id: string, data: z.infer<typeof receiptBody>, userId: string) {
    return serial(this.db, async tx => {
      const title = await this.load(tx, id);
      if (title.receivedAt) throw new ConflictException('A parcela ' + installmentLabel(title) + ' já foi recebida.');
      const { block, rest } = receiptSplit(title.amount, data.amount);
      if (block) throw new ConflictException(block);
      const paymentMethodId = data.paymentMethodId === undefined ? title.sale.paymentMethodId : data.paymentMethodId;
      if (paymentMethodId) {
        const method = await tx.paymentMethod.findUnique({ where: { id: paymentMethodId } });
        if (!method) throw new NotFoundException('Forma de pagamento não encontrada.');
        // The sale's own method still counts after it is inactivated, as it does when the sale is concluded.
        if (!method.active && paymentMethodId !== title.sale.paymentMethodId) throw new ConflictException('Escolha uma forma de pagamento ativa.');
      }
      await tx.saleInstallment.update({
        where: { id }, data: { receivedAt: storedDay(data.receivedAt), receivedAmount: data.amount, paymentMethodId, receivedById: userId },
      });
      const opened = rest && await tx.saleInstallment.create({
        data: { saleId: title.saleId, number: title.number, sub: title.sub + 1, dueDate: title.dueDate, amount: rest },
      });
      const received = await tx.saleInstallment.findUniqueOrThrow({ where: { id }, include: titleInclude });
      auditChange({ Situação: 'Em aberto' }, {
        Situação: 'Recebida', 'Recebida em': data.receivedAt, 'Valor recebido': data.amount.toFixed(2), 'Forma de pagamento': received.paymentMethod?.name ?? null,
        ...(opened ? { 'Saldo em aberto': installmentLabel(opened) + ': ' + rest.toFixed(2) } : {}),
      });
      return presentTitle(received, brazilToday());
    });
  }

  /**
   * Undoes a receipt. The part a partial receipt left open goes away and its value returns to this title, so the
   * receipts have to be undone from the last part back.
   */
  reverse(id: string) {
    return serial(this.db, async tx => {
      const title = await this.load(tx, id);
      if (!title.receivedAt || !title.receivedAmount) throw new ConflictException('A parcela ' + installmentLabel(title) + ' não foi recebida.');
      const next = await tx.saleInstallment.findUnique({ where: { saleId_number_sub: { saleId: title.saleId, number: title.number, sub: title.sub + 1 } } });
      if (next?.receivedAt) throw new ConflictException('Estorne antes a parcela ' + installmentLabel(next) + '.');
      if (next) await tx.saleInstallment.delete({ where: { id: next.id } });
      const reversed = await tx.saleInstallment.update({
        where: { id }, data: { receivedAt: null, receivedAmount: null, paymentMethodId: null, receivedById: null }, include: titleInclude,
      });
      auditChange({
        Situação: 'Recebida', 'Recebida em': dayOf(title.receivedAt), 'Valor recebido': title.receivedAmount.toFixed(2), 'Forma de pagamento': title.paymentMethod?.name ?? null,
        ...(next ? { 'Saldo em aberto': installmentLabel(next) + ': ' + next.amount.toFixed(2) } : {}),
      }, { Situação: 'Em aberto' });
      return presentTitle(reversed, brazilToday());
    });
  }

  dueDate(id: string, dueDate: string) {
    return serial(this.db, async tx => {
      const title = await this.load(tx, id);
      if (title.receivedAt) throw new ConflictException('Uma parcela recebida não muda de vencimento.');
      const changed = await tx.saleInstallment.update({ where: { id }, data: { dueDate: storedDay(dueDate) }, include: titleInclude });
      auditChange({ Vencimento: dayOf(title.dueDate) }, { Vencimento: dueDate });
      return presentTitle(changed, brazilToday());
    });
  }
}

@Controller('receivables')
export class ReceivableController {
  constructor(@Inject(ReceivableService) private receivables: ReceivableService) {}

  @Require('finance:view')
  @Get()
  list(@Query() query: unknown) { return this.receivables.list(parse(listFields, query)); }

  @Require('finance:operate')
  @Audit('Receber parcela')
  @Post(':id/receive')
  @HttpCode(200)
  receive(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.receivables.receive(parse(idField, id), parse(receiptBody, body), request.identity.id);
  }

  @Require('finance:operate')
  @Audit('Estornar recebimento')
  @Post(':id/reverse')
  @HttpCode(200)
  reverse(@Param('id') id: string) { return this.receivables.reverse(parse(idField, id)); }

  @Require('finance:operate')
  @Audit('Alterar vencimento')
  @Patch(':id')
  dueDate(@Param('id') id: string, @Body() body: unknown) { return this.receivables.dueDate(parse(idField, id), parse(dueBody, body).dueDate); }
}
