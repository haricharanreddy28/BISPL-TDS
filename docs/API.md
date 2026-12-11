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
| POST | `/companies/:id/returns/:rid/fvu` | renders the statement from the verified spec and runs the official FVU. 200 validated; 422 failed (with `errors`); 409 blocked (spec unverified or FVU jar missing). |
| POST | `/companies/:id/returns/:rid/zip` | only after the latest FVU run is `validated` and the data still matches the validated input (hash check). Creates the filing ZIP. |
| GET | `/companies/:id/packages/:pid/download` | ZIP download; checksum verified before serving (`X-Package-SHA256`) |
| POST | `/companies/:id/returns/:rid/filing` | `{filingToken, acknowledgementNo?}`, recorded after the manual portal upload |

## Not yet available
Form 24Q, 27Q, 27EQ; correction returns; NIL declaration workflow (TRACES); CSI upload and reconciliation; XLSX deductee
import; report exports (Excel, PDF, JSON); backup restore UI; Redis/BullMQ background jobs.
