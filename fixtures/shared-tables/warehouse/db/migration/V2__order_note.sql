ALTER TABLE sales.orders ADD COLUMN note TEXT;
CREATE INDEX orders_note_idx ON sales.orders (note);
