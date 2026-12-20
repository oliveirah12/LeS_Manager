-- AlterTable
ALTER TABLE "Quote" ADD COLUMN     "saleId" TEXT;

-- AlterTable
ALTER TABLE "Sale" ADD COLUMN     "deliveredAt" TIMESTAMP(3),
ADD COLUMN     "productionOrderId" TEXT;

-- AlterTable
ALTER TABLE "SaleItem" ADD COLUMN     "short" DECIMAL(30,12) NOT NULL DEFAULT 0;

-- CreateIndex
CREATE UNIQUE INDEX "Quote_saleId_key" ON "Quote"("saleId");

-- CreateIndex
CREATE UNIQUE INDEX "Sale_productionOrderId_key" ON "Sale"("productionOrderId");

-- AddForeignKey
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_productionOrderId_fkey" FOREIGN KEY ("productionOrderId") REFERENCES "ProductionOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Sales concluded before this column delivered on the conclusion.
UPDATE "Sale" SET "deliveredAt" = "concludedAt" WHERE "concludedAt" IS NOT NULL;
