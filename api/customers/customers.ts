import {
  Body, ConflictException, Controller, Delete, ForbiddenException, Get, Inject, Injectable, NotFoundException, Param, Patch, Post, Query, Req,
} from '@nestjs/common';
import { Customer, Prisma } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { canAccess } from '../access/security';
import { Audit, auditChange } from '../audit/recorder';
import { Database, idField, parse, serial } from '../shared';
import { CustomerData, customerBlock, customerFields, customerUpdateFields, formatDocument } from './rules';

const searchFields = z.object({ search: z.string().trim().max(120).optional() });
/** What a quote, an order or a sale needs to fill its copy of the customer. */
const pickerSelect = {
  id: true, name: true, document: true, contact: true, email: true, address: true, district: true, zipCode: true, city: true, state: true, active: true,
} as const satisfies Prisma.CustomerSelect;
const usage = { _count: { select: { quotes: true, orders: true, sales: true } } } as const;

const values = (customer: Omit<Customer, 'id' | 'createdAt'>) => ({
  Nome: customer.name, 'CPF/CNPJ': customer.document && formatDocument(customer.document), Contato: customer.contact, 'E-mail': customer.email,
  Endereço: customer.address, Bairro: customer.district, CEP: customer.zipCode, Cidade: customer.city, UF: customer.state,
  Observações: customer.notes, Situação: customer.active ? 'Ativo' : 'Inativo',
});

@Injectable()
export class CustomerService {
  constructor(@Inject(Database) private db: Database) {}

  /** Active customers for the pickers, by name, document or contact. A short list: the person keeps typing to narrow it. */
  search(text?: string) {
    const digits = text?.replace(/[.\-/\s]/g, '').toUpperCase();
    return this.db.customer.findMany({
      where: {
        active: true,
        ...(text ? { OR: [
          { name: { contains: text, mode: 'insensitive' } }, { contact: { contains: text, mode: 'insensitive' } },
          ...(digits ? [{ document: { contains: digits } }] : []),
        ] } : {}),
      },
      select: pickerSelect, orderBy: { name: 'asc' }, take: 20,
    });
  }

  async get(id: string) {
    const customer = await this.db.customer.findUnique({ where: { id }, select: pickerSelect });
    if (!customer) throw new NotFoundException('Cliente não encontrado.');
    return customer;
  }

  /** The whole register, inactive customers included, with what holds each one back from being deleted. */
  async register() {
    const rows = await this.db.customer.findMany({ include: usage, orderBy: { name: 'asc' } });
    return rows.map(({ _count, ...customer }) => ({ ...customer, ...(_count), deleteBlock: customerBlock(_count) }));
  }

  async create(data: CustomerData) {
    const customer = await this.db.customer.create({ data });
    auditChange(null, values(customer));
    return customer;
  }

  update(id: string, data: CustomerData) {
    return serial(this.db, async tx => {
      const before = await tx.customer.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Cliente não encontrado.');
      const customer = await tx.customer.update({ where: { id }, data });
      auditChange(values(before), values(customer));
      return customer;
    });
  }

  remove(id: string) {
    return serial(this.db, async tx => {
      const customer = await tx.customer.findUnique({ where: { id }, include: usage });
      if (!customer) throw new NotFoundException('Cliente não encontrado.');
      const block = customerBlock(customer._count);
      if (block) throw new ConflictException(block);
      await tx.customer.delete({ where: { id } });
      auditChange(values(customer), null);
      return { id };
    });
  }
}

/** Whoever fills a customer in a quote, an order or a sale reads the register, without access to the registrations. */
const readers = ['quotes:view', 'sales:view', 'production:view', 'registrations:view'];
function allowRead(request: Authenticated) {
  if (!readers.some(permission => canAccess(request.identity.permissions, permission))) throw new ForbiddenException('Seu perfil não tem acesso aos clientes.');
}

@Controller('customers')
export class CustomerController {
  constructor(@Inject(CustomerService) private customers: CustomerService) {}

  @Get()
  search(@Req() request: Authenticated, @Query() query: unknown) {
    allowRead(request);
    return this.customers.search(parse(searchFields, query).search || undefined);
  }

  @Require('registrations:view')
  @Get('register')
  register() { return this.customers.register(); }

  @Get(':id')
  get(@Req() request: Authenticated, @Param('id') id: string) {
    allowRead(request);
    return this.customers.get(parse(idField, id));
  }

  @Require('registrations:operate')
  @Audit('Cadastrar cliente')
  @Post()
  create(@Body() body: unknown) { return this.customers.create(parse(customerFields, body)); }

  @Require('registrations:operate')
  @Audit('Alterar cliente')
  @Patch(':id')
  update(@Param('id') id: string, @Body() body: unknown) { return this.customers.update(parse(idField, id), parse(customerUpdateFields, body)); }

  @Require('registrations:operate')
  @Audit('Excluir cliente')
  @Delete(':id')
  remove(@Param('id') id: string) { return this.customers.remove(parse(idField, id)); }
}
