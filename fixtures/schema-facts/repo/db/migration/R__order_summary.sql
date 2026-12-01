CREATE OR REPLACE VIEW order_summary AS
  SELECT customer_id, count(*) AS orders FROM orders GROUP BY customer_id;
