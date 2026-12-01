export type BrandOption = { id: string; sku: string; name: string; brand: string | null; free?: string };
/** A recipe color and the brands that fill it, the one with the most free balance first. Balances only come with stock:view. */
export type ColorChoice = { id: string; label: string; symbol: string; brands: BrandOption[] };
/** `needed` is what one piece takes of the color, waste included. */
export type ColoredProduct = { id: string; name: string; exactInputIds?: string[]; colors?: { id: string; needed?: string }[] };
export type ColorSelection = { color: ColorChoice; brands: BrandOption[]; brand: BrandOption | undefined; products: string[]; missing: number | null };

export const brandName = (brand: Pick<BrandOption, 'brand' | 'sku' | 'name'>) => [brand.brand, brand.sku, brand.name].filter(Boolean).join(' · ');

/** What the balance does not cover, for display only. Rounding hides what floating point adds. */
export const missingBalance = (needed: number, free: number) => {
  const missing = Number((needed - Math.max(0, free)).toFixed(6));
  return missing > 0 ? missing : null;
};

/**
 * The colors of the products in the form, each with its chosen brand. Without a valid choice it is the first one,
 * which has the most free balance. A brand that is an exact input of one of the products cannot also fill its color.
 */
export function colorSelections(
  rows: { productId: string; quantity: string }[], products: ColoredProduct[], colors: ColorChoice[], chosen: Record<string, string>,
): ColorSelection[] {
  return colors.flatMap(color => {
    const uses = rows.flatMap(row => {
      const product = products.find(item => item.id === row.productId);
      const line = product?.colors?.find(item => item.id === color.id);
      return product && line ? [{ product, needed: Number(line.needed) * (Number(row.quantity.replace(',', '.')) || 0) }] : [];
    });
    if (!uses.length) return [];
    const brands = color.brands.filter(brand => !uses.some(use => use.product.exactInputIds?.includes(brand.id)));
    const brand = brands.find(item => item.id === chosen[color.id]) ?? brands[0];
    const missing = brand?.free === undefined ? null : missingBalance(uses.reduce((sum, use) => sum + use.needed, 0), Number(brand.free));
    return [{ color, brands, brand, products: uses.map(use => use.product.name), missing }];
  });
}

/** A color without any brand is not sent, and the API explains why it cannot be produced. */
export const colorBrands = (selections: ColorSelection[]) =>
  selections.flatMap(({ color, brand }) => brand ? [{ colorInputId: color.id, inputId: brand.id }] : []);
