CREATE TYPE mood AS ENUM ('happy', 'sad', 'it''s complicated');
CREATE TYPE public.address AS (street text, city text);
CREATE DOMAIN postcode AS text CHECK (VALUE ~ '^[0-9]+$');
CREATE SEQUENCE IF NOT EXISTS invoice_no START 1000 OWNED BY invoices.number;
CREATE SEQUENCE public.batch_seq;
DROP TYPE old_mood;
DROP SEQUENCE legacy_seq;

CREATE TABLE invoices (
  id INT PRIMARY KEY,
  number BIGINT,
  mood mood
);
