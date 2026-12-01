import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { ColorMember, colorLabel, colorLabelSelect, colorMembersById } from '../catalog/colors';
import { idField, storedDecimal, symbolOf } from '../shared';
import { pickBrands } from './plan';

/** The brand chosen for each recipe color of a quote or a new order. A color left out gets its brands from the free balance. */
export const colorBrandsField = z.array(z.object({ colorInputId: idField, inputId: idField })).max(50)
  .refine(rows => new Set(rows.map(row => row.colorInputId)).size === rows.length, 'Escolha uma única marca para cada cor');
export type ColorBrand = { colorInputId: string; inputId: string };

type StoredColor = Prisma.ColorInputGetPayload<{ select: typeof colorLabelSelect }>;
type ColoredProduct = { sku: string; recipe: { inputId: string }[]; colorRecipe: { colorInput: StoredColor }[] };
/** Chooses brands of a color for what it needs. Brands in the excluded set are already exact inputs of the product. */
export type BrandPick = (color: StoredColor, needed: Prisma.Decimal, exclude: Set<string>) => { inputId: string; planned: Prisma.Decimal }[];

const usesColor = (product: ColoredProduct, colorInputId: string) => product.colorRecipe.some(row => row.colorInput.id === colorInputId);

/** Only the choices whose color is still in the recipe of some product. */
export const brandsInUse = <T extends ColorBrand>(products: ColoredProduct[], chosen: T[]) =>
  chosen.filter(row => products.some(product => usesColor(product, row.colorInputId)));

/** Today's brands of each color with their free balance, the reserved part left out. The brand with the most comes first. */
export async function rankedBrands(db: Prisma.TransactionClient, products: Pick<ColoredProduct, 'colorRecipe'>[]) {
  const colors = await colorMembersById(db, products.flatMap(product => product.colorRecipe.map(row => row.colorInput)));
  const members = new Map([...colors.values()].flat().map(member => [member.id, member]));
  const reserved = members.size ? await db.productionConsumption.groupBy({
    by: ['inputId'], where: { inputId: { in: [...members.keys()] }, item: { order: { status: 'PRINTING' } } }, _sum: { planned: true },
  }) : [];
  const free = new Map([...members.values()].map(member => [
    member.id, member.quantity.minus(reserved.find(row => row.inputId === member.id)?._sum.planned ?? 0),
  ]));
  for (const brands of colors.values()) brands.sort((a, b) => free.get(b.id)!.comparedTo(free.get(a.id)!));
  return { colors, members, free };
}
export type RankedBrands = Awaited<ReturnType<typeof rankedBrands>>;

/** Why a brand cannot fill a color today. It may be inactive, no longer match the color, or already be an exact input of the same product. */
export function brandBlock(products: ColoredProduct[], color: StoredColor, inputId: string, members: ColorMember[]) {
  const brand = members.find(member => member.id === inputId);
  if (!brand) return 'A marca escolhida para ' + colorLabel(color) + ' não está mais disponível. Escolha outra.';
  const repeated = products.find(product => usesColor(product, color.id) && product.recipe.some(row => row.inputId === inputId));
  return repeated ? brand.sku + ' já é um insumo exato de ' + repeated.sku + '. Escolha outra marca para ' + colorLabel(color) + '.' : null;
}

/** Every chosen color must be in a recipe, and its brand must be able to fill it. */
export function requireBrands(products: ColoredProduct[], chosen: ColorBrand[], colors: Map<string, ColorMember[]>) {
  for (const { colorInputId, inputId } of chosen) {
    const color = products.flatMap(product => product.colorRecipe).find(row => row.colorInput.id === colorInputId)?.colorInput;
    if (!color) throw new BadRequestException('Uma das cores escolhidas não está na ficha dos produtos.');
    const block = brandBlock(products, color, inputId, colors.get(colorInputId) ?? []);
    if (block) throw new ConflictException(block);
  }
}

/**
 * A chosen brand takes the whole color, even without balance, since a planned order may still wait for a purchase.
 * The other colors follow today's free balance. What one line takes is no longer free for the next one.
 */
export async function brandPicker(tx: Prisma.TransactionClient, products: ColoredProduct[], chosen: ColorBrand[] = []) {
  const { colors, members, free } = await rankedBrands(tx, products);
  requireBrands(products, chosen, colors);
  const pick: BrandPick = (color, needed, exclude) => {
    const choice = chosen.find(row => row.colorInputId === color.id);
    const brands = (colors.get(color.id) ?? []).filter(member => !exclude.has(member.id));
    if (!brands.length) throw new ConflictException('Nenhuma marca ativa de ' + colorLabel(color) + ' pode atender a ordem.');
    const picked = choice ? [{ inputId: choice.inputId, planned: needed }] : pickBrands(needed, brands.map(member => ({ id: member.id, free: free.get(member.id)! })));
    for (const line of picked) free.set(line.inputId, free.get(line.inputId)!.minus(line.planned));
    return picked.map(line => ({ inputId: line.inputId, planned: storedDecimal(line.planned) }));
  };
  return { pick, members };
}

/** What the forms need from each product to offer its colors. */
export const colorChoiceSelect = {
  wastePercent: true, recipe: { select: { inputId: true } }, colorRecipe: { select: { quantity: true, colorInput: { select: colorLabelSelect } } },
} as const satisfies Prisma.ProductSelect;
type ChoiceProduct = Prisma.ProductGetPayload<{ select: typeof colorChoiceSelect }>;

/** The colors a product uses. What one piece needs comes from the recipe, so it follows the same permission as the balance. */
export const productColors = (product: ChoiceProduct, seeStock: boolean) => ({
  exactInputIds: product.recipe.map(row => row.inputId),
  colors: product.colorRecipe.map(row => ({
    id: row.colorInput.id, ...(seeStock ? { needed: row.quantity.times(product.wastePercent.div(100).plus(1)).toDecimalPlaces(12) } : {}),
  })),
});

/** Each color of the recipes with its brands, the suggested one first. Balances need stock:view. */
export async function colorChoices(db: Prisma.TransactionClient, products: ChoiceProduct[], seeStock: boolean) {
  const { colors, free } = await rankedBrands(db, products);
  const stored = new Map(products.flatMap(product => product.colorRecipe.map(row => [row.colorInput.id, row.colorInput] as const)));
  return [...stored.values()].map(color => {
    const brands = colors.get(color.id) ?? [];
    return {
      id: color.id, label: colorLabel(color), symbol: brands[0] ? symbolOf(brands[0]) : '',
      brands: brands.map(brand => ({
        id: brand.id, sku: brand.sku, name: brand.name, brand: brand.brand?.name ?? null, ...(seeStock ? { free: free.get(brand.id)! } : {}),
      })),
    };
  }).sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
}
