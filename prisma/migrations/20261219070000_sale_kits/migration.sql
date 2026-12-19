-- CreateTable
CREATE TABLE "SaleKit" (
    "saleId" TEXT NOT NULL,
    "kitId" TEXT NOT NULL,
    "quantity" DECIMAL(30,12) NOT NULL,
    "salePrice" DECIMAL(30,12) NOT NULL,
    "unitCost" DECIMAL(30,12),

    CONSTRAINT "SaleKit_pkey" PRIMARY KEY ("saleId","kitId")
);

-- CreateTable
CREATE TABLE "SaleKitComponent" (
    "saleId" TEXT NOT NULL,
    "kitId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" DECIMAL(30,12) NOT NULL,
    "unitCost" DECIMAL(30,12),

    CONSTRAINT "SaleKitComponent_pkey" PRIMARY KEY ("saleId","kitId","productId")
);

-- CreateIndex
CREATE INDEX "SaleKit_kitId_idx" ON "SaleKit"("kitId");

-- CreateIndex
CREATE INDEX "SaleKitComponent_productId_idx" ON "SaleKitComponent"("productId");

-- AddForeignKey
ALTER TABLE "SaleKit" ADD CONSTRAINT "SaleKit_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleKit" ADD CONSTRAINT "SaleKit_kitId_fkey" FOREIGN KEY ("kitId") REFERENCES "Kit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleKitComponent" ADD CONSTRAINT "SaleKitComponent_saleId_kitId_fkey" FOREIGN KEY ("saleId", "kitId") REFERENCES "SaleKit"("saleId", "kitId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleKitComponent" ADD CONSTRAINT "SaleKitComponent_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

