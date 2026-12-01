ALTER TABLE orders DROP COLUMN note;
ALTER TABLE orders RENAME COLUMN created_at TO placed_at;
