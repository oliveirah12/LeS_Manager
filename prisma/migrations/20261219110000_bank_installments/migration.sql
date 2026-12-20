-- AlterTable
ALTER TABLE "SaleInstallment" ADD COLUMN     "bankDate" TEXT,
ADD COLUMN     "bankKey" TEXT,
ADD COLUMN     "bankProvider" TEXT;

-- CreateIndex
CREATE INDEX "SaleInstallment_bankProvider_bankDate_bankKey_idx" ON "SaleInstallment"("bankProvider", "bankDate", "bankKey");

-- AddForeignKey
ALTER TABLE "SaleInstallment" ADD CONSTRAINT "SaleInstallment_bankProvider_bankDate_bankKey_fkey" FOREIGN KEY ("bankProvider", "bankDate", "bankKey") REFERENCES "BankReconciliation"("provider", "date", "key") ON DELETE SET NULL ON UPDATE CASCADE;

