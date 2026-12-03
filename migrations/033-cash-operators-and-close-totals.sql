CREATE TABLE cash_operators (
  id text PRIMARY KEY,
  unit_id text NOT NULL REFERENCES business_units(id),
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX cash_operator_unit_name ON cash_operators(unit_id,lower(name));

ALTER TABLE cash_sessions
  ADD COLUMN operator_id text REFERENCES cash_operators(id),
  ADD COLUMN operator_name text,
  ADD COLUMN sales_cents bigint CHECK (sales_cents >= 0),
  ADD COLUMN cash_cents bigint CHECK (cash_cents >= 0),
  ADD COLUMN credit_cents bigint CHECK (credit_cents >= 0),
  ADD COLUMN debit_cents bigint CHECK (debit_cents >= 0),
  ADD COLUMN postpaid_cents bigint CHECK (postpaid_cents >= 0),
  ADD COLUMN pix_cents bigint CHECK (pix_cents >= 0);

CREATE VIEW cash_day_totals AS
SELECT unit_id, (opened_at AT TIME ZONE 'America/Sao_Paulo')::date business_date,
       count(*) FILTER (WHERE closed_at IS NULL)::int open_count,
       count(*) FILTER (WHERE closed_at IS NOT NULL)::int closed_count,
       count(*) FILTER (WHERE closed_at IS NOT NULL AND sales_cents IS NULL)::int missing_count,
       sum(sales_cents) sales_cents, sum(cash_cents) cash_cents, sum(credit_cents) credit_cents,
       sum(debit_cents) debit_cents, sum(postpaid_cents) postpaid_cents, sum(pix_cents) pix_cents
FROM cash_sessions
GROUP BY unit_id, (opened_at AT TIME ZONE 'America/Sao_Paulo')::date;
