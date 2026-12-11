-- BARG TDS Manager - initial schema (PostgreSQL 14+)
-- Money is stored as BIGINT paise (1 INR = 100 paise). Rates are basis points (1000 = 10.00%).

CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_super_admin BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,            -- SHA-256 of the cookie value; the raw token is never stored
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  tan TEXT NOT NULL UNIQUE,
  pan_enc TEXT,                            -- AES-256-GCM ciphertext
  cin TEXT,
  gstin TEXT,
  entity_type TEXT NOT NULL DEFAULT 'Private Limited Company',
  deductor_category TEXT,
  branch_division TEXT,
  address_line1 TEXT,
  address_line2 TEXT,
  city TEXT,
  state_code TEXT,
  pin_code TEXT,
  email TEXT,
  phone TEXT,
  responsible_person_name TEXT,
  responsible_person_pan_enc TEXT,         -- AES-256-GCM ciphertext
  designation TEXT,
  responsible_address TEXT,
  mobile TEXT,
  signatory_name TEXT,
  financial_year TEXT NOT NULL DEFAULT '2025-26',
  default_quarter SMALLINT NOT NULL DEFAULT 2,
  default_form TEXT NOT NULL DEFAULT '26Q',
  statement_type TEXT NOT NULL DEFAULT 'regular',
  currency TEXT NOT NULL DEFAULT 'INR',
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_company_roles (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('company_admin','accountant','reviewer','read_only')),
  PRIMARY KEY (user_id, company_id)
);

CREATE TABLE IF NOT EXISTS deductees (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  pan_enc TEXT,                            -- AES-256-GCM ciphertext, NULL when PAN is not available
  pan_hash TEXT,                           -- HMAC-SHA256 of normalised PAN, for lookup and duplicate checks
  pan_available BOOLEAN NOT NULL DEFAULT FALSE,
  deductee_type TEXT NOT NULL CHECK (deductee_type IN ('individual','huf','company','firm','other')),
  deductee_category TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deductees_company_idx ON deductees(company_id);
CREATE UNIQUE INDEX IF NOT EXISTS deductees_company_pan_uq ON deductees(company_id, pan_hash) WHERE pan_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS challans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  bsr_code TEXT NOT NULL,
  serial_no TEXT NOT NULL,
  deposit_date DATE NOT NULL,
  cin TEXT,                                -- challan identification number
  payment_classification TEXT NOT NULL DEFAULT '200',
  tds_principal_paise BIGINT NOT NULL CHECK (tds_principal_paise >= 0),
  surcharge_paise BIGINT NOT NULL DEFAULT 0 CHECK (surcharge_paise >= 0),
  cess_paise BIGINT NOT NULL DEFAULT 0 CHECK (cess_paise >= 0),
  interest_paise BIGINT NOT NULL DEFAULT 0 CHECK (interest_paise >= 0),
  late_fee_paise BIGINT NOT NULL DEFAULT 0 CHECK (late_fee_paise >= 0),
  penalty_paise BIGINT NOT NULL DEFAULT 0 CHECK (penalty_paise >= 0),
  other_paise BIGINT NOT NULL DEFAULT 0 CHECK (other_paise >= 0),
  total_paise BIGINT NOT NULL CHECK (total_paise >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, bsr_code, serial_no, deposit_date)
);

CREATE TABLE IF NOT EXISTS tds_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  deductee_id UUID NOT NULL REFERENCES deductees(id) ON DELETE CASCADE,
  financial_year TEXT NOT NULL,
  quarter SMALLINT NOT NULL CHECK (quarter BETWEEN 1 AND 4),
  section TEXT NOT NULL,
  invoice_no TEXT,
  invoice_date DATE,
  payment_date DATE NOT NULL,
  deduction_date DATE NOT NULL,
  gross_amount_paise BIGINT NOT NULL CHECK (gross_amount_paise >= 0),
  gst_paise BIGINT NOT NULL DEFAULT 0 CHECK (gst_paise >= 0),
  gst_excluded BOOLEAN NOT NULL DEFAULT FALSE,
  taxable_amount_paise BIGINT NOT NULL CHECK (taxable_amount_paise >= 0),
  rate_bp INTEGER NOT NULL CHECK (rate_bp >= 0),
  tds_paise BIGINT NOT NULL CHECK (tds_paise >= 0),
  surcharge_paise BIGINT NOT NULL DEFAULT 0 CHECK (surcharge_paise >= 0),
  cess_paise BIGINT NOT NULL DEFAULT 0 CHECK (cess_paise >= 0),
  total_tax_paise BIGINT NOT NULL CHECK (total_tax_paise >= 0),
  deposited_paise BIGINT NOT NULL DEFAULT 0 CHECK (deposited_paise >= 0),
  ldc_certificate_no TEXT,
  ldc_rate_bp INTEGER,
  ldc_valid_to DATE,
  ldc_max_amount_paise BIGINT,
  non_deduction_reason TEXT,
  rule_version TEXT NOT NULL,
  calc_basis TEXT NOT NULL,                -- human-readable explanation of the rate applied
  override_reason TEXT,
  remarks TEXT,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (total_tax_paise = tds_paise + surcharge_paise + cess_paise)
);
CREATE INDEX IF NOT EXISTS tx_company_period_idx ON tds_transactions(company_id, financial_year, quarter);
CREATE INDEX IF NOT EXISTS tx_deductee_idx ON tds_transactions(deductee_id);

CREATE TABLE IF NOT EXISTS challan_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  challan_id UUID NOT NULL REFERENCES challans(id) ON DELETE CASCADE,
  transaction_id UUID NOT NULL REFERENCES tds_transactions(id) ON DELETE CASCADE,
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (challan_id, transaction_id)
);

CREATE TABLE IF NOT EXISTS tds_returns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  financial_year TEXT NOT NULL,
  quarter SMALLINT NOT NULL CHECK (quarter BETWEEN 1 AND 4),
  form TEXT NOT NULL CHECK (form IN ('24Q','26Q','27Q','27EQ')),
  statement_type TEXT NOT NULL CHECK (statement_type IN ('regular','correction')),
  status TEXT NOT NULL DEFAULT 'draft',    -- draft | app_validated | fvu_failed | fvu_validated | zip_generated | filed
  filing_token TEXT,
  acknowledgement_no TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, financial_year, quarter, form, statement_type)
);

CREATE TABLE IF NOT EXISTS fvu_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_id UUID NOT NULL REFERENCES tds_returns(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('blocked','failed','validated','error')),
  fvu_jar_sha256 TEXT,
  fvu_version TEXT,
  input_sha256 TEXT NOT NULL,
  input_path TEXT,
  output_sha256 TEXT,
  output_path TEXT,
  exit_code INTEGER,
  message TEXT NOT NULL,
  log_path TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS filing_packages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_id UUID NOT NULL REFERENCES tds_returns(id) ON DELETE CASCADE,
  fvu_run_id UUID NOT NULL REFERENCES fvu_runs(id),
  zip_name TEXT NOT NULL,
  zip_path TEXT NOT NULL,
  zip_sha256 TEXT NOT NULL,
  fvu_sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  company_id UUID REFERENCES companies(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT,
  ip TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb   -- never contains PAN/TAN values or bank data
);
CREATE INDEX IF NOT EXISTS audit_company_idx ON audit_logs(company_id, at);

-- Nature of payment for sections that have several rate categories (e.g. 194J professional vs technical).
ALTER TABLE tds_transactions ADD COLUMN IF NOT EXISTS nature_of_payment TEXT NOT NULL DEFAULT 'default';
