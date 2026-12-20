import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { dayOf, installmentLabel, owed, storedDay } from './rules';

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

type Received = { number: number; sub: number; receivedAt: Date | null; receivedAmount: Prisma.Decimal | null };

/** Undoes every receipt of a sale at once: the parts opened by partial receipts go away and each installment is whole again. */
export async function reverseTitles(tx: Prisma.TransactionClient, saleId: string, titles: Received[]) {
  await tx.saleInstallment.deleteMany({ where: { saleId, sub: { gt: 0 } } });
  await tx.saleInstallment.updateMany({ where: { saleId }, data: { receivedAt: null, receivedAmount: null, paymentMethodId: null, receivedById: null } });
  return titles.filter(row => row.receivedAt && row.receivedAmount)
    .map(row => installmentLabel(row) + ': ' + row.receivedAmount!.toFixed(2) + ' em ' + dayOf(row.receivedAt!));
}
