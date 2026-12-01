CREATE TABLE sales.orders (
  id INT PRIMARY KEY,
  total DECIMAL(10, 2)
);

CREATE TABLE sales.shipments (
  id INT PRIMARY KEY,
  order_id INT
);

CREATE TABLE customer (
  id INT PRIMARY KEY,
  name TEXT
);

CREATE TABLE invoices (
  id INT PRIMARY KEY
);
