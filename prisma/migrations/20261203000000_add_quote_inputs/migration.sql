-- CreateEnum
CREATE TYPE "ExtraAllocation" AS ENUM ('VALUE', 'EQUAL', 'TOTAL');

-- CreateTable
CREATE TABLE "QuoteInput" (
    "quoteId" TEXT NOT NULL,
    "inputId" TEXT NOT NULL,
    "quantity" DECIMAL(30,12) NOT NULL,
    "allocation" "ExtraAllocation" NOT NULL,

    CONSTRAINT "QuoteInput_pkey" PRIMARY KEY ("quoteId","inputId")
);

-- CreateIndex
CREATE INDEX "QuoteInput_inputId_idx" ON "QuoteInput"("inputId");

-- AddForeignKey
ALTER TABLE "QuoteInput" ADD CONSTRAINT "QuoteInput_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "Quote"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteInput" ADD CONSTRAINT "QuoteInput_inputId_fkey" FOREIGN KEY ("inputId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
