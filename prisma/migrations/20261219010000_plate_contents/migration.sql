-- What each plate prints. Until now the pieces were only counted when the order ended, with its last plate,
-- so every saved order and quote gives all of its pieces to its last plate.
CREATE TABLE "QuoteSlotItem" (
    "slotId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" DECIMAL(30,12) NOT NULL,

    CONSTRAINT "QuoteSlotItem_pkey" PRIMARY KEY ("slotId","productId")
);

CREATE TABLE "ProductionSlotItem" (
    "slotId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" DECIMAL(30,12) NOT NULL,

    CONSTRAINT "ProductionSlotItem_pkey" PRIMARY KEY ("slotId","productId")
);

CREATE INDEX "QuoteSlotItem_productId_idx" ON "QuoteSlotItem"("productId");
CREATE INDEX "ProductionSlotItem_productId_idx" ON "ProductionSlotItem"("productId");

ALTER TABLE "QuoteSlotItem" ADD CONSTRAINT "QuoteSlotItem_slotId_fkey" FOREIGN KEY ("slotId") REFERENCES "QuoteSlot"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "QuoteSlotItem" ADD CONSTRAINT "QuoteSlotItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionSlotItem" ADD CONSTRAINT "ProductionSlotItem_slotId_fkey" FOREIGN KEY ("slotId") REFERENCES "ProductionSlot"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProductionSlotItem" ADD CONSTRAINT "ProductionSlotItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO "QuoteSlotItem" ("slotId", "productId", "quantity")
SELECT slot."id", item."productId", item."quantity"
FROM "QuoteSlot" slot JOIN "QuoteItem" item ON item."quoteId" = slot."quoteId"
WHERE slot."position" = (SELECT MAX(other."position") FROM "QuoteSlot" other WHERE other."quoteId" = slot."quoteId");

INSERT INTO "ProductionSlotItem" ("slotId", "productId", "quantity")
SELECT slot."id", item."productId", item."planned"
FROM "ProductionSlot" slot JOIN "ProductionItem" item ON item."orderId" = slot."orderId"
WHERE slot."position" = (SELECT MAX(other."position") FROM "ProductionSlot" other WHERE other."orderId" = slot."orderId");
