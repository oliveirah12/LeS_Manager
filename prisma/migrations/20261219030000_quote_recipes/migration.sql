-- CreateTable
CREATE TABLE "QuoteRecipeInput" (
    "quoteId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "inputId" TEXT NOT NULL,
    "quantity" DECIMAL(30,12) NOT NULL,

    CONSTRAINT "QuoteRecipeInput_pkey" PRIMARY KEY ("quoteId","productId","inputId")
);

-- CreateTable
CREATE TABLE "QuoteRecipeColor" (
    "quoteId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "colorInputId" TEXT NOT NULL,
    "quantity" DECIMAL(30,12) NOT NULL,

    CONSTRAINT "QuoteRecipeColor_pkey" PRIMARY KEY ("quoteId","productId","colorInputId")
);

-- CreateIndex
CREATE INDEX "QuoteRecipeInput_inputId_idx" ON "QuoteRecipeInput"("inputId");

-- CreateIndex
CREATE INDEX "QuoteRecipeColor_colorInputId_idx" ON "QuoteRecipeColor"("colorInputId");

-- AddForeignKey
ALTER TABLE "QuoteRecipeInput" ADD CONSTRAINT "QuoteRecipeInput_quoteId_productId_fkey" FOREIGN KEY ("quoteId", "productId") REFERENCES "QuoteItem"("quoteId", "productId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteRecipeInput" ADD CONSTRAINT "QuoteRecipeInput_inputId_fkey" FOREIGN KEY ("inputId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteRecipeColor" ADD CONSTRAINT "QuoteRecipeColor_quoteId_productId_fkey" FOREIGN KEY ("quoteId", "productId") REFERENCES "QuoteItem"("quoteId", "productId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteRecipeColor" ADD CONSTRAINT "QuoteRecipeColor_colorInputId_fkey" FOREIGN KEY ("colorInputId") REFERENCES "ColorInput"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

