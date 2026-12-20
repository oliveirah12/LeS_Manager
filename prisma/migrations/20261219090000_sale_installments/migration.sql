-- CreateTable
CREATE TABLE "SaleInstallment" (
    "id" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "sub" INTEGER NOT NULL DEFAULT 0,
    "dueDate" DATE NOT NULL,
    "amount" DECIMAL(30,12) NOT NULL,
    "receivedAt" DATE,
    "receivedAmount" DECIMAL(30,12),
    "paymentMethodId" TEXT,
    "receivedById" TEXT,

    CONSTRAINT "SaleInstallment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SaleInstallment_dueDate_idx" ON "SaleInstallment"("dueDate");

-- CreateIndex
CREATE UNIQUE INDEX "SaleInstallment_saleId_number_sub_key" ON "SaleInstallment"("saleId", "number", "sub");

-- AddForeignKey
ALTER TABLE "SaleInstallment" ADD CONSTRAINT "SaleInstallment_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleInstallment" ADD CONSTRAINT "SaleInstallment_paymentMethodId_fkey" FOREIGN KEY ("paymentMethodId") REFERENCES "PaymentMethod"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleInstallment" ADD CONSTRAINT "SaleInstallment_receivedById_fkey" FOREIGN KEY ("receivedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

