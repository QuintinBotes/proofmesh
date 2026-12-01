-- AlterTable
ALTER TABLE "customer" ADD COLUMN     "tier" TEXT NOT NULL,
ADD COLUMN     "locale" TEXT NOT NULL DEFAULT 'en',
DROP COLUMN "nickname";

-- CreateIndex
CREATE INDEX "customer_tier_idx" ON "customer"("tier");

-- CreateIndex
CREATE INDEX CONCURRENTLY "customer_locale_idx" ON "customer"("locale");
