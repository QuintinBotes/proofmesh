CREATE INDEX ix_product_sku ON product (sku);
CREATE INDEX CONCURRENTLY ix_product_name ON product (name);
