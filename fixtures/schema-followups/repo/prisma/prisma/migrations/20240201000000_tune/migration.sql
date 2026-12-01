ALTER TABLE "customer" ADD COLUMN "locale" TEXT NOT NULL;
ALTER TABLE "customer" DROP COLUMN "nickname";
CREATE INDEX "customer_locale_idx" ON "customer" ("locale");
