import type { BrandOption, ColorChoice, ColoredProduct } from './color-choice';
import type { MixedCost } from './margin-help';
import type { RecipeLines } from './recipe-draft';

export type QuoteStatus = 'DRAFT' | 'SENT' | 'APPROVED' | 'REJECTED' | 'CANCELED';
export type QuoteAction = 'edit' | 'send' | 'approve' | 'reject' | 'cancel' | 'delete';
export type QuoteDetail = { label: string; value: string };
/** Margins, budget and result only come with stock:view. */
export type QuoteItem = {
  productId: string; sku: string; name: string; symbol: string; imageFileId: string | null; colors: string[]; quantity: string; salePrice: string; total: string; marginPercent?: string | null;
  /** Of the quantity, the pieces taken from stock, and their own price. Null follows `salePrice`. */
  fromStock: string; stockPrice: string | null;
  /** The one price the customer sees: the line total over the quantity. */
  price: string;
  /** Inputs outside the plates and the expenses of this product, spread over its pieces. The customer sees neither. */
  extras: { inputId: string; sku: string; name: string; symbol: string; quantity: string }[];
  expenses: { title: string; value: string }[];
  /** The recipe edited for this quote, with stock:view. Null follows the registered recipe. */
  recipe?: { inputs: { inputId: string; sku: string; name: string; symbol: string; quantity: string | null }[]; colors: { colorInputId: string; label: string; quantity: string | null }[] } | null;
};
export type QuoteBudget = {
  machineCost: string; expenseCost: string; materialCost: string; totalCost: string; partialCost: boolean; missingCost: string[];
  /** What the pieces from stock cost at the product's average. */
  stockCost: string;
  /** `unitCost` averages the pieces from stock and the produced ones, weighted by pieces. */
  items: (MixedCost & {
    productId: string; totalCost: string; pricedCost: string | null; salePercent: string; realMargin: string | null; belowTargetMargin: boolean; stockCost: string;
    suggestedStockPrice?: string | null; extrasCost?: string; expenseCost?: string;
  })[];
};
/** A color of the recipes and its brand. The block says why the brand cannot be used today, and the balance only comes with stock:view. */
export type QuoteColor = {
  id: string; label: string;
  brand: (Omit<BrandOption, 'free'> & { symbol: string; block: string | null; needed?: string; free?: string | null }) | null;
};
export type Quote = {
  id: string; number: number; status: QuoteStatus; actions: QuoteAction[];
  /** A registered customer, and whether it is still active. A walk-in customer has only the name and contact. */
  customerId: string | null; customerActive: boolean | null;
  customerName: string; customerContact: string | null; title: string; description: string | null; details: QuoteDetail[];
  paymentTerms: string | null; cancelReason: string | null;
  /** How many plates the quote plans. */
  printPlates: number; estimatedMinutes: number; deliveryDays: number | null; validUntil: string; expired: boolean; notes: string | null;
  printer: { id: string; name: string }; user: { name: string }; createdAt: string;
  /** The plates: printer, time, lost material and pieces. What each one consumes comes only with stock:view. Plates are scheduled in the order. */
  slots: {
    position: number; printer: { id: string; name: string }; minutes: number; lossPercent: string; items: { productId: string; quantity: string }[];
    inputs?: { productId: string; inputId: string | null; colorInputId: string | null; quantity: string; label: string; symbol: string | null }[];
  }[];
  sentAt: string | null; decidedAt: string | null;
  productionOrder: { id: string; number: number } | null;
  /** The sale the approval opened. `sale` holds the values of the quote itself. */
  saleLink: { id: string; number: number } | null;
  discountPercent: string; paymentMethodId: string | null; paymentName: string | null; feePercent: string; customFee: boolean;
  /** A charged expense, such as freight, is billed to the customer too. */
  items: QuoteItem[]; colors: QuoteColor[]; expenses: { title: string; value: string; charged: boolean }[];
  sale: { gross: string; discount: string; charges: string; total: string; fee: string; net: string; profit?: string; marginPercent?: string | null } | null;
  budget: QuoteBudget | null;
};
export type QuotesView = {
  quotes: Quote[]; page: number; pageSize: number; total: number; quoteValidityDays: number;
  printers: { id: string; name: string }[]; paymentMethods: { id: string; name: string; feePercent: string | null }[];
  colors: ColorChoice[];
  /** Active inputs that can be extras. */
  inputs: { id: string; sku: string; name: string; symbol: string }[];
  /** The registered recipe and waste come with stock:view, to start an edited recipe. */
  products: (ColoredProduct & {
    sku: string; symbol: string; printMinutes: string | null; printerId: string | null; salePrice: string | null; marginPercent?: string | null; wastePercent?: string;
    recipe?: RecipeLines; free?: string;
  })[];
};
