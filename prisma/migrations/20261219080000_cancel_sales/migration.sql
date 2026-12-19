-- AlterEnum
ALTER TYPE "MovementKind" ADD VALUE 'SALE_RETURN';

-- AlterEnum
ALTER TYPE "SaleStatus" ADD VALUE 'CANCELED';

-- AlterTable
ALTER TABLE "Sale" ADD COLUMN     "cancelReason" TEXT,
ADD COLUMN     "canceledAt" TIMESTAMP(3),
ADD COLUMN     "canceledById" TEXT;

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_canceledById_fkey" FOREIGN KEY ("canceledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

