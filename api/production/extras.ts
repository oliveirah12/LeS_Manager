import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ExtraAllocation, Prisma } from '@prisma/client';
import { z } from 'zod';
import { productInclude } from '../catalog/catalog';
import { idField, positive, storedDecimal } from '../shared';
import { allocate } from '../stock/cost';
import type { PlanRow } from './plan';

/*
 * Extra inputs: what a quote or an order consumes outside the recipes, such as a bag or a label.
 * The quantity is in the input's base unit, and the allocation says how it is shared among the products.
 */

export const extraInputsField = z.array(z.object({
  inputId: idField, quantity: positive, allocation: z.enum(ExtraAllocation),
})).max(50).default([]);
export type ExtraInput = { inputId: string; quantity: Prisma.Decimal; allocation: ExtraAllocation };
export const allocationNames: Record<ExtraAllocation, string> = { VALUE: 'por produto, pelo valor', EQUAL: 'por produto, em partes iguais', TOTAL: 'no total' };

/**
 * The share of each extra for every product. TOTAL also splits by value here: the stock needs a product to issue from,
 * and only a quote keeps it off the price of each piece. Without any price, a split by value falls back to equal parts.
 */
export function allocateExtras(items: { productId: string; planned: Prisma.Decimal; salePrice: Prisma.Decimal | null }[], extras: ExtraInput[]) {
  const one = new Prisma.Decimal(1);
  return extras.flatMap(extra => {
    const values = items.map(item => item.planned.times(item.salePrice ?? 0));
    const byValue = extra.allocation !== 'EQUAL' && values.some(value => value.gt(0));
    const shares = allocate(storedDecimal(extra.quantity), byValue ? values : items.map(() => one));
    return items.flatMap((item, index) => shares[index].gt(0) ? [{ productId: item.productId, inputId: extra.inputId, planned: shares[index] }] : []);
  });
}

/**
 * Joins the extras to the consumption. An input the product already uses gets the extra added to its line, an exact one first,
 * so the order keeps one line per product and input.
 */
export function mergeExtras(rows: PlanRow[], extras: { productId: string; inputId: string; planned: Prisma.Decimal }[]) {
  const result = rows.map(row => ({ ...row }));
  for (const extra of extras) {
    const lines = result.filter(row => row.productId === extra.productId && row.inputId === extra.inputId);
    const line = lines.find(row => !row.colorInputId) ?? lines[0];
    if (line) line.planned = line.planned.plus(extra.planned);
    else result.push({ ...extra, originalInputId: null, colorInputId: null });
  }
  return result;
}

const extraInclude = { type: true, ...productInclude } as const;

/**
 * Checks the extras: each input once, an active input, and never one of the products of the same document.
 * An input that became inactive may stay where it already was (`kept`), as an inactive printer stays on its quote.
 */
export async function requireExtras(tx: Prisma.TransactionClient, extras: ExtraInput[], productIds: string[], kept: string[] = []) {
  if (!extras.length) return [];
  const ids = extras.map(extra => extra.inputId);
  if (new Set(ids).size !== ids.length) throw new BadRequestException('Inclua cada insumo extra apenas uma vez.');
  const inputs = await tx.product.findMany({ where: { id: { in: ids } }, include: extraInclude });
  for (const id of ids) {
    const input = inputs.find(row => row.id === id);
    if (!input) throw new NotFoundException('Insumo extra não encontrado.');
    if ((!input.active && !kept.includes(id)) || !input.type.isInput) throw new ConflictException(input.sku + ' não é um insumo ativo.');
    if (productIds.includes(id)) throw new ConflictException(input.sku + ' é um produto deste documento.');
  }
  return inputs;
}
