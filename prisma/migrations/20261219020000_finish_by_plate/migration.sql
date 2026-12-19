-- Each plate ends with its own losses, consumption and costs, and its good pieces enter stock reserved for the order.
-- Plates ended before this change counted nothing, so their orders keep every piece and input on the last plate.
ALTER TABLE "ProductionSlot" ADD COLUMN "absorbLoss" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "ProductionSlotItem" ADD COLUMN "lost" DECIMAL(30,12),
ADD COLUMN "unitCost" DECIMAL(30,12),
ADD COLUMN "totalCost" DECIMAL(30,12),
ADD COLUMN "lossCost" DECIMAL(30,12),
ADD COLUMN "expenseCost" DECIMAL(30,12);

ALTER TABLE "ProductionConsumption" ADD COLUMN "released" DECIMAL(30,12) NOT NULL DEFAULT 0;

CREATE TABLE "ProductionSlotInput" (
    "slotId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "inputId" TEXT NOT NULL,
    "planned" DECIMAL(30,12) NOT NULL,
    "used" DECIMAL(30,12) NOT NULL,
    "unitCost" DECIMAL(30,12),

    CONSTRAINT "ProductionSlotInput_pkey" PRIMARY KEY ("slotId","productId","inputId")
);

CREATE INDEX "ProductionSlotInput_inputId_idx" ON "ProductionSlotInput"("inputId");

ALTER TABLE "ProductionSlotInput" ADD CONSTRAINT "ProductionSlotInput_slotId_fkey" FOREIGN KEY ("slotId") REFERENCES "ProductionSlot"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProductionSlotInput" ADD CONSTRAINT "ProductionSlotInput_inputId_fkey" FOREIGN KEY ("inputId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A printing order whose last plate already freed its printer still counts its pieces with a plate that is open,
-- so they move to the open plate that comes last.
UPDATE "ProductionSlotItem" piece SET "slotId" = (
    SELECT pending."id" FROM "ProductionSlot" pending
    WHERE pending."orderId" = holder."orderId" AND pending."finishedAt" IS NULL
    ORDER BY pending."position" DESC LIMIT 1
)
FROM "ProductionSlot" holder JOIN "ProductionOrder" ord ON ord."id" = holder."orderId"
WHERE piece."slotId" = holder."id" AND ord."status" = 'PRINTING' AND holder."finishedAt" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "ProductionSlot" pending WHERE pending."orderId" = holder."orderId" AND pending."finishedAt" IS NULL);
