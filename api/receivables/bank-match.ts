import { BadRequestException, ConflictException, Controller, Get, HttpCode, Inject, Injectable, Post, Body, Query, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { Audit, auditChange, auditContext, auditTarget } from '../audit/recorder';
import { bankEntry } from '../finance/finance';
import { bankProvider } from '../finance/providers';
import { Database, idField, parse, serial } from '../shared';
import { dayOf, installmentLabel, matchPlan, rankTitles, storedDay } from './rules';
import { receiveTitle } from './titles';

const entryFields = z.object({ provider: z.string().optional(), date: z.iso.date(), key: z.string().regex(/^[a-f0-9]{64}$/) });
const suggestionQuery = entryFields.extend({ search: z.string().trim().max(120).optional() });
const matchBody = entryFields.extend({
  installments: z.array(idField).min(1, 'Escolha ao menos uma parcela').max(50).transform(ids => [...new Set(ids)]),
  /** Why the entry is smaller than the installments: the payment method's fee, or a balance the customer still owes. */
  difference: z.enum(['FEE', 'OPEN']).optional(),
  reference: z.string().trim().max(160).optional(),
});
const suggestionLimit = 50;
/** An installment received by hand is offered only near the day of the entry, so old receipts do not fill the list. */
const receiptWindow = 45 * 86_400_000;

const matchInclude = { sale: { select: { number: true, status: true, customerName: true, paymentMethodId: true } } } as const;
type MatchTitle = Prisma.SaleInstallmentGetPayload<{ include: typeof matchInclude }>;
const value = (row: MatchTitle) => row.receivedAmount ?? row.amount;
const titleName = (row: MatchTitle) => 'Venda #' + row.sale.number + ', parcela ' + installmentLabel(row);

@Injectable()
export class BankMatchService {
  constructor(@Inject(Database) private db: Database) {}

  private async credit(tx: Prisma.TransactionClient, provider: string, date: string, key: string) {
    const entry = await bankEntry(tx, provider, date, key);
    if (!entry) throw new ConflictException('Lançamento indisponível para conciliação. Atualize o extrato.');
    if (entry.direction !== 'C') throw new ConflictException('Só uma entrada do extrato paga parcelas de venda.');
    return { ...entry, value: new Prisma.Decimal(entry.amount).abs() };
  }

  /** The installments an entry may have paid: the open ones, and those received by hand and not tied to the bank yet. */
  async suggestions({ date, key, search, provider: name }: z.infer<typeof suggestionQuery>) {
    const entry = await this.credit(this.db, bankProvider(name).id, date, key);
    const day = storedDay(date).getTime();
    const number = search && /^#?\d{1,9}$/.test(search) ? Number(search.replace('#', '')) : null;
    const rows = await this.db.saleInstallment.findMany({
      where: {
        bankKey: null, OR: [{ receivedAt: null }, { receivedAt: { gte: new Date(day - receiptWindow), lte: new Date(day + receiptWindow) } }],
        sale: { status: 'DONE', ...(search ? { OR: [{ customerName: { contains: search, mode: 'insensitive' } }, ...(number === null ? [] : [{ number }])] } : {}) },
      },
      include: matchInclude, orderBy: [{ dueDate: 'asc' }, { sale: { number: 'asc' } }, { number: 'asc' }, { sub: 'asc' }], take: 1000,
    });
    const ranked = rankTitles(rows.map(row => ({ row, amount: value(row), customerName: row.sale.customerName, day: dayOf(row.receivedAt ?? row.dueDate) })),
      { amount: entry.value, date, text: entry.title + ' ' + entry.description });
    return {
      more: rows.length > suggestionLimit,
      titles: ranked.slice(0, suggestionLimit).map(({ row, exact }) => ({
        id: row.id, label: installmentLabel(row), saleNumber: row.sale.number, customerName: row.sale.customerName,
        dueDate: dayOf(row.dueDate), receivedAt: row.receivedAt && dayOf(row.receivedAt), amount: value(row), exact,
      })),
    };
  }

  /**
   * Ties an entry to the installments it paid. The open ones are received on the day of the entry, and the ones received by
   * hand only gain the link. A smaller entry needs a reason: the fee keeps them paid in full, and a balance opens the rest.
   */
  match({ date, key, installments, difference, reference, provider: name }: z.infer<typeof matchBody>, userId: string) {
    const provider = bankProvider(name).id;
    return serial(this.db, async tx => {
      const entry = await this.credit(tx, provider, date, key);
      const where = { provider, date, key };
      const current = await tx.bankReconciliation.findUnique({ where: { provider_date_key: where }, include: { _count: { select: { installments: true } } } });
      if (current?._count.installments) throw new ConflictException('Este lançamento já está ligado a parcelas. Desfaça a conciliação antes de mudar.');
      const titles = await tx.saleInstallment.findMany({
        where: { id: { in: installments } }, include: matchInclude, orderBy: [{ dueDate: 'asc' }, { sale: { number: 'asc' } }, { number: 'asc' }, { sub: 'asc' }],
      });
      if (titles.length !== installments.length || titles.some(row => row.sale.status !== 'DONE')) throw new ConflictException('Uma das parcelas mudou ou a venda foi cancelada. Escolha de novo.');
      const taken = titles.find(row => row.bankKey);
      if (taken) throw new ConflictException(titleName(taken) + ' já está ligada a outro lançamento.');
      const plan = matchPlan(entry.value, titles.map(row => ({ id: row.id, name: titleName(row), amount: value(row), received: row.receivedAt !== null })), difference);
      if (plan.block) throw new BadRequestException(plan.block);
      await tx.bankReconciliation.upsert({
        where: { provider_date_key: where }, create: { ...where, userId, reference: reference || null },
        update: { userId, ...(reference === undefined ? {} : { reference: reference || null }) },
      });
      for (const row of titles) {
        const amount = plan.receipts.get(row.id);
        if (amount) await receiveTitle(tx, row, { receivedAt: date, amount, paymentMethodId: row.sale.paymentMethodId, userId });
      }
      await tx.saleInstallment.updateMany({ where: { id: { in: installments } }, data: { bankProvider: provider, bankDate: date, bankKey: key } });
      auditContext({ 'Data do lançamento': date, 'Valor do lançamento': entry.value.toFixed(2) });
      auditChange({ Conferido: current !== null }, {
        Conferido: true, Parcelas: titles.map(row => titleName(row) + ': ' + (plan.receipts.get(row.id) ?? value(row)).toFixed(2) + (row.receivedAt ? '' : ' (recebida agora)')),
        ...(plan.difference.gt(0) ? { [difference === 'FEE' ? 'Taxa descontada' : 'Saldo em aberto']: plan.difference.toFixed(2) } : {}),
      });
      return { received: plan.receipts.size, linked: titles.length, difference: plan.difference };
    });
  }
}

@Controller('receivables/bank')
export class BankMatchController {
  constructor(@Inject(BankMatchService) private matches: BankMatchService) {}

  @Require('finance:operate')
  @Get()
  suggestions(@Query() query: unknown) { return this.matches.suggestions(parse(suggestionQuery, query)); }

  @Require('finance:operate')
  @Audit('Conciliar lançamento com parcelas')
  @Post()
  @HttpCode(200)
  match(@Req() request: Authenticated, @Body() body: unknown) {
    const data = parse(matchBody, body);
    auditTarget([bankProvider(data.provider).id, data.date, data.key].join(':'));
    return this.matches.match(data, request.identity.id);
  }
}
