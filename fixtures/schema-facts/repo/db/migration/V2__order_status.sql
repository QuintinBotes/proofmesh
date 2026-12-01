ALTER TABLE orders ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'new';
ALTER TABLE orders ADD CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES accounts (id);
