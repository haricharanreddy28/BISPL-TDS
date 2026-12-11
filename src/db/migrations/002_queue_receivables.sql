-- FVU runs can be queued (BullMQ). A run is 'queued' until a worker picks it up.
ALTER TABLE fvu_runs DROP CONSTRAINT IF EXISTS fvu_runs_status_check;
ALTER TABLE fvu_runs ADD CONSTRAINT fvu_runs_status_check CHECK (status IN ('queued','blocked','failed','validated','error'));
ALTER TABLE fvu_runs ADD COLUMN IF NOT EXISTS job_id TEXT;

-- TDS deducted BY customers from the company's own income (credits claimed by the company).
CREATE TABLE IF NOT EXISTS tds_receivables (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  customer_name TEXT NOT NULL,
  customer_tan TEXT,
  financial_year TEXT NOT NULL,
  quarter SMALLINT NOT NULL CHECK (quarter BETWEEN 1 AND 4),
  section TEXT,
  receipt_date DATE,
  gross_amount_paise BIGINT NOT NULL CHECK (gross_amount_paise >= 0),
  tds_amount_paise BIGINT NOT NULL CHECK (tds_amount_paise >= 0),
  certificate_no TEXT,
  remarks TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS receivables_company_idx ON tds_receivables(company_id, financial_year, quarter);
