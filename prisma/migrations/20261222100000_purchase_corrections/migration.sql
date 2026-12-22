-- AlterEnum
ALTER TYPE "MovementKind" ADD VALUE 'PURCHASE_ADJUST_IN';
ALTER TYPE "MovementKind" ADD VALUE 'PURCHASE_ADJUST_OUT';

-- AlterTable
ALTER TABLE "Movement" ADD COLUMN     "purchaseId" TEXT;

-- AlterTable
ALTER TABLE "Purchase" ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "PurchaseRevision" (
    "id" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "costInStock" DECIMAL(30,12) NOT NULL,
    "costIssued" DECIMAL(30,12) NOT NULL,

    CONSTRAINT "PurchaseRevision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Movement_purchaseId_idx" ON "Movement"("purchaseId");

-- CreateIndex
CREATE INDEX "PurchaseRevision_userId_idx" ON "PurchaseRevision"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseRevision_purchaseId_number_key" ON "PurchaseRevision"("purchaseId", "number");

-- AddForeignKey
ALTER TABLE "Movement" ADD CONSTRAINT "Movement_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseRevision" ADD CONSTRAINT "PurchaseRevision_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseRevision" ADD CONSTRAINT "PurchaseRevision_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Links each existing purchase entry to its purchase, so a correction finds its own units by one column.
UPDATE "Movement" AS m SET "purchaseId" = i."purchaseId" FROM "PurchaseItem" AS i WHERE i."movementId" = m."id";
