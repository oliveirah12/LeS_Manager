-- CreateEnum
CREATE TYPE "LostDisposition" AS ENUM ('DISCARD', 'REUSE');

-- CreateEnum
CREATE TYPE "ProductFileKind" AS ENUM ('FILE', 'PHOTO');

-- AlterEnum
ALTER TYPE "QuoteStatus" ADD VALUE 'CANCELED';

-- DropIndex
DROP INDEX "QuoteSlot_printerId_plannedStart_idx";

-- AlterTable
ALTER TABLE "ProductFile" ADD COLUMN     "kind" "ProductFileKind" NOT NULL DEFAULT 'FILE';

-- AlterTable
ALTER TABLE "ProductInput" ALTER COLUMN "quantity" DROP NOT NULL;

-- AlterTable
ALTER TABLE "ProductColorInput" ALTER COLUMN "quantity" DROP NOT NULL;

-- AlterTable
ALTER TABLE "ProductionOrder" ADD COLUMN     "customerContact" TEXT,
ADD COLUMN     "customerId" TEXT,
ADD COLUMN     "customerName" TEXT;

-- AlterTable
ALTER TABLE "Quote" DROP COLUMN "plannedStart",
ADD COLUMN     "cancelReason" TEXT,
ADD COLUMN     "customerId" TEXT,
ADD COLUMN     "paymentTerms" TEXT;

-- AlterTable
ALTER TABLE "QuoteItem" ADD COLUMN     "stockPrice" DECIMAL(30,12);

-- AlterTable
ALTER TABLE "QuoteInput" DROP CONSTRAINT "QuoteInput_pkey",
DROP COLUMN "allocation",
ADD COLUMN     "productId" TEXT;

-- Extras were shared by the whole quote. They now belong to a product: the first product of the quote takes them.
UPDATE "QuoteInput" e SET "productId" = (SELECT MIN(i."productId") FROM "QuoteItem" i WHERE i."quoteId" = e."quoteId");
DELETE FROM "QuoteInput" WHERE "productId" IS NULL;
ALTER TABLE "QuoteInput" ALTER COLUMN "productId" SET NOT NULL,
ADD CONSTRAINT "QuoteInput_pkey" PRIMARY KEY ("quoteId", "productId", "inputId");

-- AlterTable
ALTER TABLE "QuoteSlot" DROP COLUMN "plannedStart",
ADD COLUMN     "lossPercent" DECIMAL(5,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "ProductionExpense" ADD COLUMN     "charged" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "productId" TEXT;

-- AlterTable
ALTER TABLE "QuoteExpense" ADD COLUMN     "charged" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "ProductionSlot" ADD COLUMN     "lossPercent" DECIMAL(5,2) NOT NULL DEFAULT 0,
ADD COLUMN     "replacesId" TEXT,
ALTER COLUMN "plannedStart" DROP NOT NULL,
ALTER COLUMN "expectedEnd" DROP NOT NULL;

-- AlterTable
ALTER TABLE "ProductionSlotItem" ADD COLUMN     "lostDisposition" "LostDisposition",
ADD COLUMN     "produced" DECIMAL(30,12),
ADD COLUMN     "reuseProductId" TEXT;

-- AlterTable
ALTER TABLE "ProductionSlotInput" ALTER COLUMN "used" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Sale" ADD COLUMN     "customerAddress" TEXT,
ADD COLUMN     "customerCity" TEXT,
ADD COLUMN     "customerDistrict" TEXT,
ADD COLUMN     "customerDocument" TEXT,
ADD COLUMN     "customerEmail" TEXT,
ADD COLUMN     "customerId" TEXT,
ADD COLUMN     "customerState" TEXT,
ADD COLUMN     "customerZipCode" TEXT,
ADD COLUMN     "paymentTerms" TEXT;

-- DropEnum
DROP TYPE "ExtraAllocation";

-- CreateTable
CREATE TABLE "ProductLink" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "label" TEXT,
    "url" TEXT NOT NULL,

    CONSTRAINT "ProductLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Customer" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "document" TEXT,
    "contact" TEXT,
    "email" TEXT,
    "address" TEXT,
    "district" TEXT,
    "zipCode" TEXT,
    "city" TEXT,
    "state" TEXT,
    "notes" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Customer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuoteItemExpense" (
    "id" TEXT NOT NULL,
    "quoteId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "value" DECIMAL(30,12) NOT NULL,

    CONSTRAINT "QuoteItemExpense_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuoteSlotInput" (
    "id" TEXT NOT NULL,
    "slotId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "inputId" TEXT,
    "colorInputId" TEXT,
    "quantity" DECIMAL(30,12) NOT NULL,

    CONSTRAINT "QuoteSlotInput_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SaleCharge" (
    "id" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "value" DECIMAL(30,12) NOT NULL,

    CONSTRAINT "SaleCharge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProductLink_productId_position_key" ON "ProductLink"("productId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_document_key" ON "Customer"("document");

-- CreateIndex
CREATE INDEX "Customer_name_idx" ON "Customer"("name");

-- CreateIndex
CREATE INDEX "QuoteItemExpense_quoteId_productId_idx" ON "QuoteItemExpense"("quoteId", "productId");

-- CreateIndex
CREATE INDEX "QuoteSlotInput_slotId_idx" ON "QuoteSlotInput"("slotId");

-- CreateIndex
CREATE INDEX "QuoteSlotInput_inputId_idx" ON "QuoteSlotInput"("inputId");

-- CreateIndex
CREATE INDEX "QuoteSlotInput_colorInputId_idx" ON "QuoteSlotInput"("colorInputId");

-- CreateIndex
CREATE INDEX "SaleCharge_saleId_idx" ON "SaleCharge"("saleId");

-- CreateIndex
CREATE INDEX "ProductionOrder_customerId_idx" ON "ProductionOrder"("customerId");

-- CreateIndex
CREATE INDEX "Quote_customerId_idx" ON "Quote"("customerId");

-- CreateIndex
CREATE INDEX "QuoteSlot_printerId_idx" ON "QuoteSlot"("printerId");

-- CreateIndex
CREATE INDEX "ProductionSlotItem_reuseProductId_idx" ON "ProductionSlotItem"("reuseProductId");

-- CreateIndex
CREATE INDEX "Sale_customerId_idx" ON "Sale"("customerId");

-- AddForeignKey
ALTER TABLE "ProductLink" ADD CONSTRAINT "ProductLink_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductionOrder" ADD CONSTRAINT "ProductionOrder_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteInput" ADD CONSTRAINT "QuoteInput_quoteId_productId_fkey" FOREIGN KEY ("quoteId", "productId") REFERENCES "QuoteItem"("quoteId", "productId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteItemExpense" ADD CONSTRAINT "QuoteItemExpense_quoteId_productId_fkey" FOREIGN KEY ("quoteId", "productId") REFERENCES "QuoteItem"("quoteId", "productId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteSlotInput" ADD CONSTRAINT "QuoteSlotInput_slotId_fkey" FOREIGN KEY ("slotId") REFERENCES "QuoteSlot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteSlotInput" ADD CONSTRAINT "QuoteSlotInput_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteSlotInput" ADD CONSTRAINT "QuoteSlotInput_inputId_fkey" FOREIGN KEY ("inputId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteSlotInput" ADD CONSTRAINT "QuoteSlotInput_colorInputId_fkey" FOREIGN KEY ("colorInputId") REFERENCES "ColorInput"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductionSlot" ADD CONSTRAINT "ProductionSlot_replacesId_fkey" FOREIGN KEY ("replacesId") REFERENCES "ProductionSlot"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductionSlotItem" ADD CONSTRAINT "ProductionSlotItem_reuseProductId_fkey" FOREIGN KEY ("reuseProductId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleCharge" ADD CONSTRAINT "SaleCharge_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateIndex
CREATE INDEX "ProductionExpense_productId_idx" ON "ProductionExpense"("productId");

-- AddForeignKey
ALTER TABLE "ProductionExpense" ADD CONSTRAINT "ProductionExpense_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
