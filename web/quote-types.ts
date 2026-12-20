import type { BrandOption, ColorChoice, ColoredProduct } from './color-choice';
import type { MixedCost } from './margin-help';
import type { RecipeLines } from './recipe-draft';

export type QuoteStatus = 'DRAFT' | 'SENT' | 'APPROVED' | 'REJECTED';
export type QuoteAction = 'edit' | 'send' | 'approve' | 'reject' | 'delete';
export type QuoteDetail = { label: string; value: string };
/** Margins, budget and result only come with stock:view. */
export type QuoteItem = {
  productId: string; sku: string; name: string; symbol: string; imageFileId: string | null; colors: string[]; quantity: string; salePrice: string; total: string; marginPercent?: string | null;
  /** Of the quantity, the pieces taken from stock. */
  fromStock: string;
  /** The recipe edited for this quote, with stock:view. Null follows the registered recipe. */
  recipe?: { inputs: { inputId: string; sku: string; name: string; symbol: string; quantity: string }[]; colors: { colorInputId: string; label: string; quantity: string }[] } | null;
};
export type QuoteBudget = {
  machineCost: string; expenseCost: string; materialCost: string; totalCost: string; partialCost: boolean; missingCost: string[];
  /** What the pieces from stock cost at the product's average. */
  stockCost: string;
  /** `unitCost` averages the pieces from stock and the produced ones, weighted by pieces. */
  items: (MixedCost & { productId: string; totalCost: string; pricedCost: string | null; salePercent: string; realMargin: string | null; belowTargetMargin: boolean; stockCost: string })[];
};
/** A color of the recipes and its brand. The block says why the brand cannot be used today, and the balance only comes with stock:view. */
export type QuoteColor = {
  id: string; label: string;
  brand: (Omit<BrandOption, 'free'> & { symbol: string; block: string | null; needed?: string; free?: string | null }) | null;
};
export type Quote = {
  id: string; number: number; status: QuoteStatus; actions: QuoteAction[];
  customerName: string; customerContact: string | null; title: string; description: string | null; details: QuoteDetail[];
  /** How many plates the quote plans. */
  printPlates: number; estimatedMinutes: number; deliveryDays: number | null; plannedStart: string | null; validUntil: string; expired: boolean; notes: string | null;
  printer: { id: string; name: string }; user: { name: string }; createdAt: string;
  /** The plate groups: printer, time and an optional forecast start each. */
  slots: { position: number; printer: { id: string; name: string }; plannedStart: string | null; minutes: number; items: { productId: string; quantity: string }[] }[]; sentAt: string | null; decidedAt: string | null;
  productionOrder: { id: string; number: number } | null;
  /** The sale the approval opened. `sale` holds the values of the quote itself. */
  saleLink: { id: string; number: number } | null;
  discountPercent: string; paymentMethodId: string | null; paymentName: string | null; feePercent: string; customFee: boolean;
  items: QuoteItem[]; colors: QuoteColor[]; expenses: { title: string; value: string }[];
  extraInputs: { inputId: string; sku: string; name: string; symbol: string; quantity: string; allocation: 'VALUE' | 'EQUAL' | 'TOTAL' }[];
  sale: { gross: string; discount: string; total: string; fee: string; net: string; profit?: string; marginPercent?: string | null } | null;
  budget: QuoteBudget | null;
};
export type QuotesView = {
  quotes: Quote[]; page: number; pageSize: number; total: number; quoteValidityDays: number;
  printers: { id: string; name: string }[]; paymentMethods: { id: string; name: string; feePercent: string | null }[];
  colors: ColorChoice[];
  /** Active inputs that can be extras. */
  inputs: { id: string; sku: string; name: string; symbol: string }[];
  /** The registered recipe and waste come with stock:view, to start an edited recipe. */
  products: (ColoredProduct & { sku: string; symbol: string; printMinutes: string | null; salePrice: string | null; marginPercent?: string | null; wastePercent?: string; recipe?: RecipeLines; free?: string })[];
};
