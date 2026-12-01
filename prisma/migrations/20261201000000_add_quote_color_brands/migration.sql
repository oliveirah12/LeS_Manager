-- CreateTable
CREATE TABLE "QuoteColorBrand" (
    "quoteId" TEXT NOT NULL,
    "colorInputId" TEXT NOT NULL,
    "inputId" TEXT NOT NULL,

    CONSTRAINT "QuoteColorBrand_pkey" PRIMARY KEY ("quoteId","colorInputId")
);

-- CreateIndex
CREATE INDEX "QuoteColorBrand_colorInputId_idx" ON "QuoteColorBrand"("colorInputId");

-- CreateIndex
CREATE INDEX "QuoteColorBrand_inputId_idx" ON "QuoteColorBrand"("inputId");

-- AddForeignKey
ALTER TABLE "QuoteColorBrand" ADD CONSTRAINT "QuoteColorBrand_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "Quote"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteColorBrand" ADD CONSTRAINT "QuoteColorBrand_colorInputId_fkey" FOREIGN KEY ("colorInputId") REFERENCES "ColorInput"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteColorBrand" ADD CONSTRAINT "QuoteColorBrand_inputId_fkey" FOREIGN KEY ("inputId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

