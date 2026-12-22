import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Customer, Prisma } from '@prisma/client';

export type CustomerChoice = { customerId?: string | null; customerName?: string; customerContact?: string | null };
export type ResolvedCustomer = { customerId: string | null; customerName: string; customerContact: string | null; customer: Customer | null };

/**
 * The one rule for the customer of a quote, an order or a sale. A registered customer must exist and be active, unless it is
 * the one the document already has (`currentId`), so inactivating a customer never locks what was made for it. A field left
 * out comes from the register, null clears it and typed text wins. Without a registered customer the name is required.
 * The returned `customer` lets the caller fill the rest of its copy, such as the invoice data of a sale.
 */
export async function resolveCustomer(tx: Prisma.TransactionClient, choice: CustomerChoice, currentId?: string | null): Promise<ResolvedCustomer> {
  const customerId = choice.customerId ?? null;
  const customer = customerId ? await tx.customer.findUnique({ where: { id: customerId } }) : null;
  if (customerId && !customer) throw new NotFoundException('Cliente não encontrado.');
  if (customer && !customer.active && customer.id !== currentId) {
    throw new ConflictException('O cliente ' + customer.name + ' está inativo. Reative-o no cadastro ou escolha outro.');
  }
  const customerName = choice.customerName?.trim() || customer?.name;
  if (!customerName) throw new BadRequestException('Informe o nome do cliente.');
  const customerContact = choice.customerContact === undefined ? customer?.contact ?? null : choice.customerContact?.trim() || null;
  return { customerId, customerName, customerContact, customer };
}
