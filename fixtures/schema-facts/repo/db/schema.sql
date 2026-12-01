-- Reporting schema, applied by hand.
CREATE TABLE reporting.daily_totals (
  day DATE NOT NULL,
  total NUMERIC(12, 2) NOT NULL DEFAULT 0,
  region VARCHAR(8),
  PRIMARY KEY (day, region)
);

CREATE INDEX ix_daily_totals_region ON reporting.daily_totals (region);

CREATE VIEW reporting.recent_totals AS
  SELECT day, total FROM reporting.daily_totals WHERE day > now() - interval '30 days';

CREATE PROCEDURE reporting.refresh_totals() LANGUAGE sql AS $$
  DELETE FROM reporting.daily_totals;
$$;

CREATE TRIGGER trg_totals_audit AFTER INSERT ON reporting.daily_totals
  FOR EACH ROW EXECUTE FUNCTION audit_totals();
