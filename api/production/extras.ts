import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { productInclude } from '../catalog/catalog';
import { idField, positive } from '../shared';
import type { PlanRow } from './plan';

/*
 * Extra inputs: what one product of a quote or an order consumes outside its plates, such as a bag or a label.
 * The quantity is in the input's base unit, for the product's whole line.
 */

export const extraInputsField = z.array(z.object({ inputId: idField, quantity: positive })).max(50).default([]);
export type ExtraInput = { inputId: string; quantity: Prisma.Decimal };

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

/** The part of a line's value that its produced pieces carry; the rest stays with the pieces from stock. */
export const lineShare = (value: Prisma.Decimal, produced: Prisma.Decimal, quantity: Prisma.Decimal) =>
  quantity.gt(0) ? value.times(produced).div(quantity).toDecimalPlaces(12) : value;

type Line = { productId: string; planned: Prisma.Decimal; fromStock: Prisma.Decimal };
/** What the produced pieces carry of a product's own expense, which belongs to all its pieces, produced or from stock. */
export const productionPart = (value: Prisma.Decimal, item: Line) => lineShare(value, item.planned, item.planned.plus(item.fromStock));

/** What the pieces from stock keep of each product's own expenses: it goes with them to the sale and never into the average. */
export function stockExpenses(expenses: { productId?: string | null; value: Prisma.Decimal }[], items: Line[]) {
  const parts = new Map<string, Prisma.Decimal>();
  for (const row of expenses) {
    const item = row.productId ? items.find(line => line.productId === row.productId) : undefined;
    if (!item || !item.fromStock.gt(0)) continue;
    parts.set(item.productId, (parts.get(item.productId) ?? new Prisma.Decimal(0)).plus(row.value.minus(productionPart(row.value, item))));
  }
  return parts;
}

const extraInclude = { type: true, ...productInclude } as const;

/**
 * Checks the extras of each product: each input once per product, an active input, and never one of the products of the same document.
 * An input that became inactive may stay where it already was (`kept`), as an inactive printer stays on its quote.
 */
export async function requireExtras(tx: Prisma.TransactionClient, lines: { productId: string; extras: ExtraInput[] }[], productIds: string[], kept: string[] = []) {
  for (const line of lines) {
    if (new Set(line.extras.map(extra => extra.inputId)).size !== line.extras.length) throw new BadRequestException('Inclua cada insumo extra apenas uma vez por produto.');
  }
  const ids = [...new Set(lines.flatMap(line => line.extras.map(extra => extra.inputId)))];
  if (!ids.length) return [];
  const inputs = await tx.product.findMany({ where: { id: { in: ids } }, include: extraInclude });
  for (const id of ids) {
    const input = inputs.find(row => row.id === id);
    if (!input) throw new NotFoundException('Insumo extra não encontrado.');
    if ((!input.active && !kept.includes(id)) || !input.type.isInput) throw new ConflictException(input.sku + ' não é um insumo ativo.');
    if (productIds.includes(id)) throw new ConflictException(input.sku + ' é um produto deste documento.');
  }
  return inputs;
}
