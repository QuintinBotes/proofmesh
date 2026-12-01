CREATE TABLE "customer" (
  "id" SERIAL PRIMARY KEY,
  "email_address" TEXT NOT NULL,
  "nickname" TEXT,
  "tier" TEXT NOT NULL
);

CREATE TABLE "orders" (
  "id" INTEGER PRIMARY KEY,
  "customerId" INTEGER NOT NULL
);
