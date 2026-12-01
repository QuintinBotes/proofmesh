CREATE TABLE product (
  id BIGINT PRIMARY KEY,
  name VARCHAR(80),
  sku VARCHAR(20) NOT NULL,
  notes TEXT,
  price INTEGER NOT NULL,
  stock INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX ix_product_stock ON product (stock);
