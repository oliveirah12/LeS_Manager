-- Each print slot is now a single plate. An old slot with several plates stays as one plate, since its history cannot be split.
ALTER TABLE "ProductionSlot" DROP COLUMN "plates";
ALTER TABLE "QuoteSlot" DROP COLUMN "plates";
ALTER TABLE "Quote" DROP COLUMN "printPlates";
