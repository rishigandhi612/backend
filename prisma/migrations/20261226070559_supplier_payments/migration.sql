-- AlterEnum
ALTER TYPE "LedgerAccountType" ADD VALUE 'ACCOUNTS_PAYABLE';

-- AlterTable
ALTER TABLE "vouchers" ADD COLUMN     "supplierId" TEXT,
ALTER COLUMN "customerId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "purchase_allocations" (
    "id" TEXT NOT NULL,
    "voucherId" TEXT NOT NULL,
    "purchaseInvoiceId" TEXT NOT NULL,
    "allocatedAmount" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "purchase_allocations_purchaseInvoiceId_idx" ON "purchase_allocations"("purchaseInvoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_allocations_voucherId_purchaseInvoiceId_key" ON "purchase_allocations"("voucherId", "purchaseInvoiceId");

-- CreateIndex
CREATE INDEX "vouchers_supplierId_idx" ON "vouchers"("supplierId");

-- AddForeignKey
ALTER TABLE "vouchers" ADD CONSTRAINT "vouchers_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_allocations" ADD CONSTRAINT "purchase_allocations_voucherId_fkey" FOREIGN KEY ("voucherId") REFERENCES "vouchers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_allocations" ADD CONSTRAINT "purchase_allocations_purchaseInvoiceId_fkey" FOREIGN KEY ("purchaseInvoiceId") REFERENCES "purchase_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
