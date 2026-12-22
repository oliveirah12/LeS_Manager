import { Prisma, PrismaClient } from '@prisma/client';

/**
 * Clears the operations to start over, keeping the registers. Kept: users, profiles, sessions, the bank connection and its
 * balance and statement days, and every register: products (with balance and cost cleared), kits, types, units, references,
 * colors, recipes, product costs, links and files, printers, production and company settings, suppliers, payment methods,
 * cost items and customers. Everything else goes: movements, purchases, inventories, initial loads, production orders,
 * quotes, sales, installments, reconciliations and the whole audit trail. The number sequences start again at 1.
 *
 * Without --confirm it only counts what would go. It never prints secrets: only table names and counts.
 */
type Tx = Prisma.TransactionClient;
type Delegate = { count(): Promise<number>; deleteMany(): Promise<unknown> };
/** A Prisma model by its client name, such as "saleItem". Every one of them counts and deletes the same way. */
const table = (tx: Tx, model: string) => (tx as unknown as Record<string, Delegate>)[model];
type Step = { model: string; label: string; before?: (tx: Tx) => Promise<unknown> };

/** In the order the foreign keys allow: children before their parents. */
export const steps: Step[] = [
  // An installment points at the bank entry that paid it, so the installments go first.
  { model: 'saleInstallment', label: 'Parcelas das vendas' },
  { model: 'bankReconciliation', label: 'Conciliações bancárias' },
  { model: 'quoteSlotInput', label: 'Orçamentos: consumo das placas' },
  { model: 'quoteSlotItem', label: 'Orçamentos: peças das placas' },
  { model: 'quoteSlot', label: 'Orçamentos: placas' },
  { model: 'quoteItemExpense', label: 'Orçamentos: despesas por produto' },
  { model: 'quoteInput', label: 'Orçamentos: insumos extras' },
  { model: 'quoteColorBrand', label: 'Orçamentos: marcas das cores' },
  { model: 'quoteRecipeColor', label: 'Orçamentos: fichas por cor' },
  { model: 'quoteRecipeInput', label: 'Orçamentos: fichas por insumo' },
  { model: 'quoteItem', label: 'Orçamentos: produtos' },
  { model: 'quoteExpense', label: 'Orçamentos: despesas gerais' },
  { model: 'quote', label: 'Orçamentos' },
  { model: 'purchaseRevision', label: 'Compras: correções' },
  { model: 'purchaseItemCost', label: 'Compras: rateio das despesas' },
  { model: 'purchaseCost', label: 'Compras: despesas' },
  { model: 'purchaseItem', label: 'Compras: itens' },
  { model: 'movement', label: 'Movimentações de estoque' },
  {
    model: 'purchaseDocument', label: 'Compras: documentos',
    // The files stay as unavailable rows, so the file maintenance removes their content from the disk.
    before: tx => tx.storedFile.updateMany({ where: { purchaseDocument: { isNot: null } }, data: { available: false } }),
  },
  { model: 'purchase', label: 'Compras' },
  { model: 'saleKitComponent', label: 'Vendas: componentes dos kits' },
  { model: 'saleKit', label: 'Vendas: kits' },
  { model: 'saleItem', label: 'Vendas: produtos' },
  { model: 'saleCharge', label: 'Vendas: despesas cobradas' },
  { model: 'sale', label: 'Vendas' },
  { model: 'productionRevision', label: 'Ordens: revisões' },
  { model: 'productionSlotInput', label: 'Ordens: consumo das placas' },
  { model: 'productionSlotItem', label: 'Ordens: peças das placas' },
  {
    model: 'productionSlot', label: 'Ordens: placas',
    // A replacement plate points at the one it reprints, so the links go before the plates.
    before: tx => tx.productionSlot.updateMany({ where: { replacesId: { not: null } }, data: { replacesId: null } }),
  },
  { model: 'productionConsumption', label: 'Ordens: consumo' },
  { model: 'productionExpense', label: 'Ordens: despesas' },
  { model: 'productionItem', label: 'Ordens: produtos' },
  { model: 'productionOrder', label: 'Ordens de produção' },
  { model: 'inventoryRow', label: 'Inventários: linhas' },
  { model: 'inventoryBatch', label: 'Inventários' },
  { model: 'initialImport', label: 'Cargas iniciais' },
  { model: 'auditEvent', label: 'Auditoria' },
];

/** What stays: access, the bank connection and every register. A new model must join one of the two lists. */
export const keptModels = [
  'profile', 'user', 'session', 'bankConnection', 'bankBalance', 'bankDay',
  'reference', 'unitFamily', 'unit', 'productType', 'product', 'productCost', 'productMeasure', 'storedFile', 'productFile', 'productLink',
  'productInput', 'colorInput', 'productColorInput', 'customer', 'printer', 'productionSettings', 'companySettings', 'costItem', 'paymentMethod',
  'supplier', 'kit', 'kitComponent',
];

/** Tables whose number is a sequence. They start again at 1. */
export const numberedTables = ['Purchase', 'ProductionOrder', 'Quote', 'Sale'] as const;

/** How many rows each cleared table holds, by its label. Nothing changes. */
export async function countOperations(tx: Tx | PrismaClient) {
  const rows: [string, number][] = [];
  for (const step of steps) rows.push([step.label, await table(tx as Tx, step.model).count()]);
  return rows;
}

/**
 * Clears the operations in one transaction and returns what each table lost. Callable with any client, so the HTTP tests
 * run it against their database. The audit trail goes too, as the reset was asked to leave none.
 */
export function resetOperations(db: PrismaClient) {
  return db.$transaction(async tx => {
    const rows = await countOperations(tx);
    for (const step of steps) {
      await step.before?.(tx);
      await table(tx, step.model).deleteMany();
    }
    // The products stay registered, with no balance, cost or last purchase, as if they had never moved.
    await tx.product.updateMany({
      data: { quantity: 0, currentCost: null, lastPurchaseCost: null, lastPurchaseAt: null, lastPurchaseExpense: null, lastSupplierId: null, revision: 0 },
    });
    // Fixed table names, never input: the next number of each sequence is 1.
    for (const name of numberedTables) {
      await tx.$executeRawUnsafe(`SELECT setval(pg_get_serial_sequence('"${name}"', 'number'), 1, false)`);
    }
    return rows;
  }, { timeout: 10 * 60 * 1000, maxWait: 30 * 1000 });
}

const print = (rows: [string, number][]) => {
  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, count] of rows) console.log(label.padEnd(width + 2, '.') + ' ' + count);
};

async function main() {
  const confirm = process.argv.includes('--confirm');
  const db = new PrismaClient();
  try {
    if (!confirm) {
      print(await countOperations(db));
      console.log('\nNada foi apagado. Para zerar as operações, rode de novo com --confirm.');
      return;
    }
    print(await resetOperations(db));
    console.log('\nOperações zeradas. Os cadastros, usuários e a conexão bancária foram mantidos, e a numeração recomeça em 1.');
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module) main().catch(error => { console.error((error as Error).message); process.exitCode = 1; });
