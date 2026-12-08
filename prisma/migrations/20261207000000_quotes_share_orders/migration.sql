-- Several quotes may go to one production order. Each quote still goes to one order at most.
DROP INDEX "Quote_productionOrderId_key";
CREATE INDEX "Quote_productionOrderId_idx" ON "Quote"("productionOrderId");
