ALTER TABLE product ADD COLUMN reserved INTEGER;
UPDATE product SET reserved = 0;
