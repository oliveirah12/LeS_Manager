import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { auditContext } from '../audit/recorder';
import { dayOf, installmentLabel, owed, receiptSplit, storedDay } from './rules';

type Opening = {
  sale: { id: string; paymentMethodId: string | null; installments: { id: string; number: number; amount: Prisma.Decimal }[] };
  total: Prisma.Decimal; today: string; receive: number[]; receivedAt: string; userId: string;
};

/**
 * Turns a sale being concluded into titles to receive: its plan, or one installment due today with the whole total.
 * The chosen ones are received in full with the sale's payment method. A sale that rounds to zero owes nothing.
 */
export async function openTitles(tx: Prisma.TransactionClient, { sale, total, today, receive, receivedAt, userId }: Opening) {
  const titles = [...sale.installments];
  if (!titles.length && owed(total).gt(0)) {
    titles.push(await tx.saleInstallment.create({ data: { saleId: sale.id, number: 1, dueDate: storedDay(today), amount: owed(total) } }));
  }
  const chosen = [...new Set(receive)].sort((a, b) => a - b);
  for (const number of chosen) {
    const title = titles.find(row => row.number === number);
    if (!title) throw new BadRequestException('A venda não tem a parcela ' + number + '.');
    await tx.saleInstallment.update({
      where: { id: title.id },
      data: { receivedAt: storedDay(receivedAt), receivedAmount: title.amount, paymentMethodId: sale.paymentMethodId, receivedById: userId },
    });
  }
  return chosen;
}

type Title = { id: string; saleId: string; number: number; sub: number; dueDate: Date; amount: Prisma.Decimal; receivedAt: Date | null };
type Receipt = { receivedAt: string; amount: Prisma.Decimal; paymentMethodId: string | null; userId: string };

/** Closes a title with what came in. Less than its value opens the rest as the next sub-installment, due on the same day. */
export async function receiveTitle(tx: Prisma.TransactionClient, title: Title, { receivedAt, amount, paymentMethodId, userId }: Receipt) {
  if (title.receivedAt) throw new ConflictException('A parcela ' + installmentLabel(title) + ' já foi recebida.');
  const { block, rest } = receiptSplit(title.amount, amount);
  if (block) throw new ConflictException(block);
  await tx.saleInstallment.update({
    where: { id: title.id }, data: { receivedAt: storedDay(receivedAt), receivedAmount: amount, paymentMethodId, receivedById: userId },
  });
  return rest && await tx.saleInstallment.create({
    data: { saleId: title.saleId, number: title.number, sub: title.sub + 1, dueDate: title.dueDate, amount: rest },
  });
}

type BankLink = { bankProvider: string | null; bankDate: string | null; bankKey: string | null };
/**
 * A receipt being undone no longer explains its bank entry, so the entry goes back to pending. The other installments of
 * the same entry stay received and lose the link with it.
 */
export async function releaseEntries(tx: Prisma.TransactionClient, titles: BankLink[]) {
  const entries = new Map(titles.flatMap(({ bankProvider: provider, bankDate: date, bankKey: key }) =>
    provider && date && key ? [[provider + date + key, { provider, date, key }] as const] : []));
  for (const where of entries.values()) await tx.bankReconciliation.deleteMany({ where });
  if (entries.size) auditContext({ 'Lançamentos que voltaram a pendente': [...entries.values()].map(entry => entry.date) });
}

type Received = BankLink & { number: number; sub: number; receivedAt: Date | null; receivedAmount: Prisma.Decimal | null };

/** Undoes every receipt of a sale at once: the parts opened by partial receipts go away and each installment is whole again. */
export async function reverseTitles(tx: Prisma.TransactionClient, saleId: string, titles: Received[]) {
  await releaseEntries(tx, titles);
  await tx.saleInstallment.deleteMany({ where: { saleId, sub: { gt: 0 } } });
  await tx.saleInstallment.updateMany({ where: { saleId }, data: { receivedAt: null, receivedAmount: null, paymentMethodId: null, receivedById: null } });
  return titles.filter(row => row.receivedAt && row.receivedAmount)
    .map(row => installmentLabel(row) + ': ' + row.receivedAmount!.toFixed(2) + ' em ' + dayOf(row.receivedAt!));
}
