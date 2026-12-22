import { z } from 'zod';
import { blankToNull } from '../registrations/company';
import { nameField } from '../shared';

/** Pure rules of the customer register: no database or HTTP here. */

const digitsOnly = (value: string) => value.replace(/[.\-/\s]/g, '').toUpperCase();
/** The value of a CNPJ character: digits keep their value and the letters of the alphanumeric CNPJ count from 17 ('A'). */
const charValue = (char: string) => char.charCodeAt(0) - 48;

/** Modulo 11 check digit with the weights that the CPF and the CNPJ use. */
function checkDigit(body: string, weights: number[]) {
  const sum = [...body].reduce((total, char, index) => total + charValue(char) * weights[index], 0);
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

export function validCpf(value: string) {
  if (!/^\d{11}$/.test(value) || /^(\d)\1{10}$/.test(value)) return false;
  const first = checkDigit(value.slice(0, 9), [10, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = checkDigit(value.slice(0, 10), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  return value.endsWith(String(first) + String(second));
}

/** The CNPJ may have letters in its first 12 characters (from July 2026); the two check digits are always numbers. */
export function validCnpj(value: string) {
  if (!/^[0-9A-Z]{12}\d{2}$/.test(value) || /^(\d)\1{13}$/.test(value)) return false;
  const first = checkDigit(value.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = checkDigit(value.slice(0, 13), [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return value.endsWith(String(first) + String(second));
}

/** "12345678909" becomes "123.456.789-09" and a CNPJ "12.345.678/0001-95". Anything else is returned as it is. */
export function formatDocument(value: string) {
  if (/^\d{11}$/.test(value)) return value.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  if (/^[0-9A-Z]{14}$/.test(value)) return value.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
  return value;
}

/** Stored without punctuation, so the same document typed two ways is still one customer. */
export const documentField = z.string().trim().transform(digitsOnly)
  .refine(value => value.length === 11 ? validCpf(value) : validCnpj(value), 'Informe um CPF ou CNPJ válido');
export const zipCodeField = z.string().trim().transform(value => value.replace(/\D/g, ''))
  .refine(value => value.length === 8, 'Informe o CEP com 8 dígitos').transform(value => value.slice(0, 5) + '-' + value.slice(5));
export const stateField = z.string().trim().transform(value => value.toUpperCase())
  .refine(value => /^[A-Z]{2}$/.test(value), 'Informe a UF com 2 letras');
export const customerEmailField = z.email('Informe um e-mail válido').max(254).transform(value => value.toLowerCase());

/** A blank field is null, so clearing it on an edit removes the stored value. */
const blank = <T extends z.ZodType>(field: T) => z.preprocess(blankToNull, field.nullable()).default(null);
const text = (max: number) => z.string().trim().max(max, 'Use até ' + max + ' caracteres');

export const customerFields = z.object({
  name: nameField,
  document: blank(documentField),
  contact: blank(text(160)),
  email: blank(customerEmailField),
  address: blank(text(200)),
  district: blank(text(120)),
  zipCode: blank(zipCodeField),
  city: blank(text(120)),
  state: blank(stateField),
  notes: blank(text(500)),
  active: z.boolean().default(true),
});
// Saving an edit states the situation, so a partial request never reactivates an inactive customer.
export const customerUpdateFields = customerFields.extend({ active: z.boolean() });
export type CustomerData = z.infer<typeof customerFields>;

/**
 * The copy fields of a sale, optional for the caller: left out, they come from the chosen customer; null clears them.
 * The same validation of the register applies, so a walk-in customer gets the same checks.
 */
const copy = <T extends z.ZodType>(field: T) => z.preprocess(blankToNull, field.nullable()).optional();
export const saleCustomerFields = {
  customerId: z.uuid().nullable().optional(),
  customerContact: copy(text(160)),
  customerDocument: copy(documentField),
  customerEmail: copy(customerEmailField),
  customerAddress: copy(text(200)),
  customerDistrict: copy(text(120)),
  customerZipCode: copy(zipCodeField),
  customerCity: copy(text(120)),
  customerState: copy(stateField),
};

export type CustomerCopy = {
  customerName: string; customerContact: string | null; customerDocument: string | null; customerEmail: string | null; customerAddress: string | null;
  customerDistrict: string | null; customerZipCode: string | null; customerCity: string | null; customerState: string | null;
};
type RegisteredCustomer = { name: string; document: string | null; contact: string | null; email: string | null; address: string | null; district: string | null; zipCode: string | null; city: string | null; state: string | null };
type TypedCopy = { customerName?: string } & Partial<Record<Exclude<keyof CustomerCopy, 'customerName'>, string | null>>;

/** What the document keeps: each field typed wins, a field left out comes from the register, and without a register it stays empty. */
export function customerCopy(typed: TypedCopy, customer: RegisteredCustomer | null): CustomerCopy {
  const pick = (value: string | null | undefined, registered: string | null | undefined) => value === undefined ? registered ?? null : value;
  const name = typed.customerName?.trim() || customer?.name;
  if (!name) throw new Error('Informe o nome do cliente.');
  return {
    customerName: name,
    customerContact: pick(typed.customerContact, customer?.contact), customerDocument: pick(typed.customerDocument, customer?.document),
    customerEmail: pick(typed.customerEmail, customer?.email), customerAddress: pick(typed.customerAddress, customer?.address),
    customerDistrict: pick(typed.customerDistrict, customer?.district), customerZipCode: pick(typed.customerZipCode, customer?.zipCode),
    customerCity: pick(typed.customerCity, customer?.city), customerState: pick(typed.customerState, customer?.state),
  };
}

/** Why a customer cannot be deleted, or null. One already in a quote, an order or a sale is inactivated instead. */
export function customerBlock(usage: { quotes: number; orders: number; sales: number }) {
  if (usage.quotes || usage.orders || usage.sales) return 'O cliente consta em orçamentos, ordens ou vendas. Inative-o para tirá-lo das listas.';
  return null;
}
