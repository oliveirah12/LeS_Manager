-- AlterTable
ALTER TABLE "QuoteItem" ADD COLUMN     "fromStock" DECIMAL(30,12) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "ProductionItem" ADD COLUMN     "fromStock" DECIMAL(30,12) NOT NULL DEFAULT 0;

