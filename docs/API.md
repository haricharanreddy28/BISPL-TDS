# BARG TDS Manager – API reference (v0.1)

All routes are under `/api`. JSON in and out. Money input is a rupee string with at most two decimals (e.g. `"50000.50"`).
Money output uses paise integers in `*Paise` fields (100 paise = 1 rupee).

## Conventions
- **Session**: `barg_sid` cookie (HttpOnly, SameSite=Strict), obtained from `POST /api/auth/login`.
- **CSRF**: every non-GET request must send `X-CSRF-Token` with the value returned by login or `/api/auth/me`.
- **Company isolation**: company routes return `404` to users with no membership and `403` when the role lacks the action.
- **Errors**: `{ "error": "message" }`, plus `details` or `issues` where relevant.

## Authentication
| Method | Path | Notes |
|---|---|---|
| POST | `/auth/login` | `{email,password}`. Rate limited (10 per 15 min per IP). Locks after 5 failures for 15 min. |
| GET | `/auth/me` | Current user and CSRF token. |
| POST | `/auth/logout` | Ends the session. |
| GET | `/health` | Public liveness check. |

## Companies, users, audit
| Method | Path | Role |
|---|---|---|
| GET | `/companies` | any signed-in user (own companies only) |
| POST | `/companies` | super admin |
| GET | `/companies/:id` | read |
| PUT | `/companies/:id` | company admin (deductor master data, validated) |
| POST | `/companies/:id/members` | company admin: `{email, fullName?, password?, role}` (creates the user if new) |
| POST | `/users` | super admin: `{email, fullName, password}` |
| GET | `/companies/:id/dashboard?fy=&quarter=&form=` | read |
| GET | `/companies/:id/audit` | company admin |

Roles: `super_admin` (all actions), `company_admin` (all company actions), `accountant` (enter data, validate, generate),
`reviewer` (read and validate), `read_only` (read).

## Deductees
| Method | Path | Notes |
|---|---|---|
| GET | `/companies/:id/deductees?q=` | PAN is masked in responses |
| POST | `/companies/:id/deductees` | `{name, pan?, deducteeType, deducteeCategory?}`. Duplicate PAN returns 409. |
| DELETE | `/companies/:id/deductees/:did` | refused if the deductee has transactions |
| POST | `/companies/:id/deductees/import` | `text/csv` body with header `name,pan,deductee_type,deductee_category`; up to 5000 rows; per-row errors returned |
| GET | `/deductees/template.csv`, `/deductees/template.xlsx` | import templates |

## TDS transactions
| Method | Path | Notes |
|---|---|---|
| POST | `/companies/:id/transactions/preview` | calculates without saving: rate, taxable base, TDS, basis, warnings |
| POST | `/companies/:id/transactions` | see body below; returns the stored TDS and basis |
| GET | `/companies/:id/transactions?fy=&quarter=` | |
| DELETE | `/companies/:id/transactions/:tid` | refused once challans are allocated |

Transaction body: `deducteeId, section, natureOfPayment?, invoiceNo?, invoiceDate?, paymentDate, deductionDate, grossAmount,
gstAmount?, gstExcluded?, financialYear?, confirmations?[], ldc? {certificateNo, rate (basis points), validTo, maxAmount?},
override? {tds, reason (min 5 chars)}, nonDeductionReason?, remarks?`

Sections configured for FY 2025-26 (rule set `FY2025-26.v1`, **status: pending official verification**): 194C, 194J, 194H,
194I(a), 194I(b), 194A, 194Q. Any other section returns 400 and must be handled by an override with a reason.

## Challans
| Method | Path | Notes |
|---|---|---|
| GET | `/companies/:id/challans` | includes allocated and available balance |
| POST | `/companies/:id/challans` | `{bsrCode (7 digits), serialNo, depositDate, cin?, tdsPrincipal, surcharge?, cess?, interest?, lateFee?, penalty?, other?, totalAmount?}`. Duplicate → 409. |
| DELETE | `/companies/:id/challans/:cid` | refused while allocations exist |
| POST | `/companies/:id/challans/:cid/allocations` | `{transactionId, amount}`. Both rows are locked. Over-allocation → 409. |
| DELETE | `/companies/:id/allocations/:aid` | |

## Returns and official validation
| Method | Path | Notes |
|---|---|---|
| POST | `/companies/:id/returns` | `{financialYear, quarter, form:"26Q", statementType:"regular"}`. 24Q, 27Q, 27EQ and correction returns return 501. |
| GET | `/companies/:id/returns/:rid` | return, application-level issues, recent FVU runs, FVU availability |
| POST | `/companies/:id/returns/:rid/validate` | application-level checks; status becomes `app_validated` when there are no errors |
| POST | `/companies/:id/returns/:rid/fvu` | renders the statement from the verified spec and runs the official FVU. Without `REDIS_URL`: 200 validated; 422 failed (with `errors`); 409 blocked (spec unverified or FVU jar missing). With `REDIS_URL`: 202 `{status:"queued", runId}`; poll the run below. |
| GET | `/companies/:id/returns/:rid/fvu-runs/:runId` | run status (`queued`, `validated`, `failed`, `blocked`), message, `job_id` |
| GET | `/companies/:id/returns/:rid/fvu-runs/:runId/log` | decrypted FVU log. Requires validate permission. Each read is audited. |
| POST | `/companies/:id/returns/:rid/zip` | only after the latest FVU run is `validated` and the data still matches the validated input (hash check). Creates the filing ZIP, stored encrypted. |
| GET | `/companies/:id/packages/:pid/download` | ZIP download; decrypted and checksum verified before serving (`X-Package-SHA256`) |
| POST | `/companies/:id/returns/:rid/filing` | `{filingToken, acknowledgementNo?}`, recorded after the manual portal upload |

## Compliance
| Method | Path | Notes |
|---|---|---|
| GET | `/companies/:id/compliance?fy=2025-26` | per quarter: statement due date, deposit due dates, classification, estimated Section 234E fee and 201(1)/201(1A) interest. Values depend on `COMPLIANCE.v1` (pending verification). |

## Deductee and challan imports
| Method | Path | Notes |
|---|---|---|
| POST | `/companies/:id/deductees/import-xlsx` | XLSX upload (raw body). Same columns and per-row errors as CSV import. |
| GET | `/deductees/template.xlsx` | blank XLSX template with example row (synthetic PAN) |
| POST | `/companies/:id/challans/reconcile` | CSV body (`text/csv`) with headers `bsr_code, serial_no, deposit_date, amount`. Matches each row to the ledger and returns per-row results. This is a generic list, not CSI. |

## Receivables
| Method | Path | Notes |
|---|---|---|
| GET | `/companies/:id/receivables?fy=&quarter=` | TDS deducted by customers |
| POST | `/companies/:id/receivables` | `{customerName, customerTan?, financialYear, quarter, section, receiptDate, grossAmount, tdsAmount, certificateNo?}` |
| DELETE | `/companies/:id/receivables/:rid` | |

## Reports and forms
| Method | Path | Notes |
|---|---|---|
| GET | `/companies/:id/reports/:type?format=csv\|json\|xlsx\|pdf&fy=&quarter=&asOf=` | types: `deductee-register`, `challan-register`, `quarterly-summary`, `section-summary`, `vendor-summary`, `challan-utilization`, `outstanding-tds`, `interest-late-fee`, `validation-errors`, `receivables`, `fvu-output` (needs `returnId`, validated run only), `project-backup` (JSON, includes decrypted PAN, company admins only) |
| GET | `/forms` | status of each form: 26Q `spec_not_verified`; 24Q, 27Q, 27EQ `not_started`; correction returns `blocked_official_data` |

## Not yet available
Form 24Q, 27Q, 27EQ; correction returns; NIL declaration workflow (TRACES); CSI file format; backup restore through the API
(use `scripts/restore.sh`); Next.js frontend.
