-- CreateTable
CREATE TABLE "QuoteSlot" (
    "id" TEXT NOT NULL,
    "quoteId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "plates" INTEGER,
    "printerId" TEXT NOT NULL,
    "plannedStart" TIMESTAMP(3),
    "minutes" INTEGER NOT NULL,

    CONSTRAINT "QuoteSlot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductionSlot" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "plates" INTEGER,
    "printerId" TEXT NOT NULL,
    "plannedStart" TIMESTAMP(3) NOT NULL,
    "minutes" INTEGER NOT NULL,
    "expectedEnd" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "printMinutes" INTEGER,
    "machineCost" DECIMAL(30,12),

    CONSTRAINT "ProductionSlot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "QuoteSlot_printerId_plannedStart_idx" ON "QuoteSlot"("printerId", "plannedStart");

-- CreateIndex
CREATE UNIQUE INDEX "QuoteSlot_quoteId_position_key" ON "QuoteSlot"("quoteId", "position");

-- CreateIndex
CREATE INDEX "ProductionSlot_printerId_plannedStart_idx" ON "ProductionSlot"("printerId", "plannedStart");

-- CreateIndex
CREATE UNIQUE INDEX "ProductionSlot_orderId_position_key" ON "ProductionSlot"("orderId", "position");

-- AddForeignKey
ALTER TABLE "QuoteSlot" ADD CONSTRAINT "QuoteSlot_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "Quote"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteSlot" ADD CONSTRAINT "QuoteSlot_printerId_fkey" FOREIGN KEY ("printerId") REFERENCES "Printer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductionSlot" ADD CONSTRAINT "ProductionSlot_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "ProductionOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductionSlot" ADD CONSTRAINT "ProductionSlot_printerId_fkey" FOREIGN KEY ("printerId") REFERENCES "Printer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Every existing quote and order becomes a single session with its own printer, start and time, so nothing changes for them.
INSERT INTO "QuoteSlot" ("id", "quoteId", "position", "plates", "printerId", "plannedStart", "minutes")
SELECT gen_random_uuid()::text, "id", 1, "printPlates", "printerId", "plannedStart", "estimatedMinutes" FROM "Quote";

INSERT INTO "ProductionSlot" ("id", "orderId", "position", "plates", "printerId", "plannedStart", "minutes", "expectedEnd", "startedAt", "finishedAt", "printMinutes", "machineCost")
SELECT gen_random_uuid()::text, o."id", 1, q."printPlates", o."printerId", o."plannedStart", o."estimatedMinutes", o."expectedEnd", o."startedAt",
       CASE WHEN o."status" = 'DONE' THEN o."finishedAt" END, o."printMinutes", o."machineCost"
FROM "ProductionOrder" o LEFT JOIN "Quote" q ON q."productionOrderId" = o."id";
