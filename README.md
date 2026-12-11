# BARG TDS Manager

TDS return preparation, validation and filing-ZIP generation for **BARG INFO SOLUTIONS PRIVATE LIMITED** (TAN `HYDC16217F`).
Form 26Q, FY 2025-26, Q2 are the defaults.

> **Release status: not production-ready.** The official Protean FVU integration is built but has not been run against the
> real FVU, because the FVU jar, its manual and the 26Q file specification could not be obtained in the build environment
> (see *Blockers*). The application will not produce a genuine `.fvu` file or a filing ZIP until those are supplied and
> verified. No validation result in this release is an official result.

## Status

### Implemented and tested (90 automated tests pass)
- **Authentication**: scrypt password hashes, server-side sessions (token stored as SHA-256), HttpOnly/SameSite=Strict cookies,
  CSRF tokens on every state change, login rate limit, lockout after 5 failures, generic error messages.
- **Roles and isolation**: super admin, company admin, accountant, reviewer, read-only. Users without membership get 404.
- **Encryption**: PAN and responsible-person PAN encrypted with AES-256-GCM. PAN lookups use an HMAC blind index. Listings show masked PAN only.
- **Deductees**: create, list, search, delete (guarded), PAN validation, duplicate-PAN guard, CSV import with per-row errors, CSV template.
- **TDS engine**: versioned rule sets per financial year. Thresholds (single and annual), GST exclusion, nature-based rates
  (194C individual/HUF vs others, 194J professional/technical), Section 206AA 20% floor without PAN, lower/nil deduction
  certificates with limits, 194Q excess-over-threshold logic, rounding to the rupee, mandatory-reason overrides. Integer paise arithmetic.
- **Transactions**: FY and quarter derived from the deduction date. Rejects dates outside the FY, deduction before payment,
  duplicate invoices. Advisory lock per deductee so concurrent entries cannot both miss a threshold.
- **Challans**: BSR (7 digits) and serial validation, component totals, duplicate guard, multiple allocations per challan.
  Allocations lock both rows, refuse over-allocation of the challan or the transaction, and keep the deposited amount in step.
- **Application-level validation**: deductor mandatory fields, TAN/PAN/PIN/state/email/mobile formats, FY and quarter checks,
  section configured, recalculation of stored TDS, duplicate transactions, missing challan allocation, challan over-allocation,
  NIL-return detection. Each issue references its record.
- **Spec-driven statement renderer**: record scopes, field sources, required and length checks, delimited or fixed layout,
  encoding and line endings, all taken from a spec file. Refuses any spec that is not `verified`.
- **FVU adapter**: isolated 0700 workspace per run, Java invoked with arguments from the verified spec, timeout, output
  capture, error-line extraction. Reports `validated` only when exit code 0, the spec's success marker is present and exactly one output file exists.
  Its control flow is tested with a *harness executable* (`tests/fixtures/fake-java-harness.sh`). That harness is not the FVU and produces no official result.
- **ZIP packaging**: contains only the FVU output file. The ZIP is re-opened and its entry checked against the validated SHA-256.
  Built only from a validated run. Before ZIP creation the statement is re-rendered and its hash compared with the validated input,
  so edited data cannot be packaged under an old validation. Download verifies the stored checksum.
- **Audit log**: actions recorded with ids and counts only (no PAN, TAN or bank data). Visible to company admins.
- **Dashboard**: TDS deducted, deposited (allocated), vendor payments, deductee and challan counts, pending tax, unallocated
  challan balance, interest and late fee, return status list.
- **Operator console** (`public/`): plain HTML/JS, served by the backend. Login, dashboard, deductees, TDS entries with preview,
  challans and allocation, and the return steps. Verified in headless Chromium.
- **Compliance calendar** (`src/tds/compliance.ts`): statement due dates per quarter, deposit due dates (7th of the next month,
  30 April for March), Section 234E fee (Rs 200 per day, capped at the statement's TDS), Section 201(1) and 201(1A) interest
  estimates, and quarter classification (no deductions, deducted but no TDS, deducted but not deposited, deducted and deposited).
  Served by `GET /companies/:id/compliance`.
- **Official validation pipeline** (`src/services/fvuPipeline.ts`): one code path for inline and queued runs. Refuses NIL returns,
  application-level errors and unverified specs. FVU log and output are stored encrypted (`logs/<id>.log.enc`, `fvu/<id>.fvu.enc`).
- **Background queue**: when `REDIS_URL` is set, `POST .../fvu` returns 202 and the job runs in a BullMQ worker (`npm run start:worker`).
  The queue test runs a real request through Redis and a worker and checks that the run is recorded.
- **Filing ZIP**: built in memory, re-opened and checked against the validated hash, then stored encrypted (`packages/<id>.zip.enc`).
- **Challan reconciliation**: upload a CSV list of challans (BSR, serial, date, amount). Each row is matched to the ledger and
  mismatches are reported per row. This matches a generic list, not the CSI file format (see blockers).
- **Deductee XLSX import and template**, plus the existing CSV import.
- **Receivables**: record TDS deducted by customers (section, gross, TDS, certificate number) per quarter.
- **Reports** (`GET /companies/:id/reports/:type?format=csv|json|xlsx|pdf`): deductee register, challan register, quarterly
  summary, section summary, vendor summary, challan utilisation, outstanding TDS, interest and late fee, validation errors,
  receivables, FVU output (binary, only from a validated run), and a project backup (JSON, company admins only).
  CSV output has a BOM, CRLF line endings and neutralises spreadsheet formulas.
- **Forms registry** (`GET /forms`): reports the status of each form. Only 26Q has a spec; the others are listed as not started or blocked.
- **Encrypted FVU logs**: logs are encrypted at rest and decrypted only for users with validate permission.
- **Backup and restore**: `scripts/backup.sh` and `scripts/restore.sh`.
- **Deployment files**: Dockerfile (Java runtime + Node), docker-compose (PostgreSQL, app, Nginx), Nginx config with TLS
  and security headers, backup script, `.env.example`.

### Implemented but not verified against official sources
- **TDS rates, thresholds and rules for FY 2025-26** (`src/tds/rules.ts`). They are working values, marked
  `pending_official_verification`. They must be checked against the Finance Act and CBDT notifications before use. The
  engine records the rule-set version on each transaction and in each preview.
- **Compliance rules** (`src/tds/compliance.ts`, `COMPLIANCE.v1`): due dates, Section 234E fee and 201(1)/201(1A) interest
  are computed from these rules and are marked `pending_official_verification`. Check them against the Act and CBDT notices before relying on the amounts.
- **Deployment files**: Docker and Nginx were written but not built or run in this environment (Docker is not available here).

### Not implemented in this release
- **Official e-TDS file layout** for 26Q: `specs/26Q/fvu-9.5.json` is generated from the official v7.8 layout (`specs/26Q/source/layout-v7.8.json`) by `scripts/build-26q-spec.py`. It has the file header, batch header, one challan record per challan followed by its deductee records, with the official field positions. It stays `status: "UNVERIFIED"` until the official FVU validates a statement built from it. Generation is refused until then.
- **Official FVU invocation**: the `fvu.args`, `outputExtension`, `successPattern` and `errorPattern` fields in the spec are empty.
- **Next.js / React / Tailwind / shadcn frontend**: not built. The console in `public/` is an interim operator UI.
- Form 24Q, 27Q, 27EQ; correction returns (both need official specs and data; the form registry marks them).
- NIL declaration (TRACES) guidance workflow.
- CSI file format: reconciliation works on a generic CSV list only.
- Restore through the UI (use `scripts/restore.sh`).

## Blockers

| # | Blocker | Why it blocks | What unblocks it |
|---|---|---|---|
| 1 | **Official Protean FVU jar** (9.5 for FY 2025-26, if applicable) | The sandbox cannot reach `proteantech.in`, `incometax.gov.in` or `tdscpc.gov.in` (HTTP 403 from the egress proxy). The FVU is also not on any package registry. | An operator downloads the FVU from the official Protean / TIN-NSDL pages and mounts it as `FVU_JAR_PATH`. Redistribution is not permitted, so it is not included in the repository. |
| 2 | **Official FVU manual (command-line syntax, exit codes, output and error reporting)** | Protean's own documentation could not be retrieved, so the invocation in the spec cannot be filled in. Guessing it is not allowed. | Copy the documented unattended command into `specs/26Q/fvu-9.5.json` (`fvu.args`) with its success and error patterns. |
| 3 | **Official 26Q e-TDS file format (record codes, field positions, separators, encoding, control totals)** | Not obtainable here. Third-party descriptions exist, but they are not the official specification, so they are not used. | Fill the `records` section from the Protean file-format document for the same FVU version, set `status` to `verified` and record `sourceDocuments`. |
| 4 | **Verified FY 2025-26 TDS rates and thresholds** | Entered as working values, not verified against the Finance Act. | Verify `src/tds/rules.ts` against the Act and notifications, set `status` to `verified` and list `verifiedAgainst`. |
| 5 | **Portal acceptance test** | Only an authorised filing can confirm portal acceptance. Test or fabricated returns must never be submitted. | Run one real return through the authorised portal workflow. Record the token with the `filing` endpoint. |

**Note on deadlines:** the Q2 quarterly statement for FY 2025-26 was due on 31 October 2025, and the current date is
9 December 2026. A late fee under Section 234E and interest under Section 201(1A) may apply. Confirm the exact amounts with a
qualified person before filing. The application does not compute them yet.

## Verification performed

```
npm test        # 90 tests: unit (28), spec/FVU-harness/packaging (16), HTTP integration (15), compliance (7), 26Q spec (9),
                # feature endpoints (13), queue via Redis and BullMQ (1). Needs PostgreSQL and Redis running.
npm run typecheck
```

Manual checks also passed: company and deductee entry, TDS calculation for each rule type, challan duplicate and
over-allocation refusals, cross-company access (404), read-only writes (403), account lockout, FVU and ZIP refusals
while the spec is unverified, and the console in headless Chromium.

## Quick start (development)

Requirements: Node.js 22, PostgreSQL 14+ (16 tested), Java 17+ only when running the FVU.

```bash
npm install
cp .env.example .env          # set DATABASE_URL, ENCRYPTION_KEY (base64 of 32 random bytes), PORT
npm run build                 # compiles to dist/; migrate and create-admin run from dist/
set -a && . ./.env && set +a  # the app reads environment variables only; it does not load .env itself
npm run migrate
ADMIN_EMAIL=you@company.example ADMIN_NAME="Your Name" ADMIN_PASSWORD='at-least-12-characters' npm run create-admin
npm run start                 # http://localhost:8080 (or the PORT in .env)
```

The app does not read `.env` by itself, so load it into the shell (the `set -a` line) in every new terminal before starting it.
`npm run dev` also works after that, but it runs `tsx watch` and does not need the build step.

Tests use `TEST_DATABASE_URL` (default `postgres://barg:barg@localhost:5432/barg_tds_test`). The integration test **drops and
recreates the public schema** of that database. Never point it at real data.

## Installing the official FVU (on the server)

1. Download the FVU jar and its user documentation from the official Protean eGov / TIN-NSDL pages (the same
   Protean site cited in the specification). Confirm the version applicable to FY 2025-26 and Form 26Q.
2. Check the licence terms before copying the jar to a server.
3. Place the jar at `./fvu/fvu.jar` (mounted read-only into the container at `/opt/fvu/fvu.jar`), or set `FVU_JAR_PATH`.
4. Record the documented command-line invocation in `specs/26Q/fvu-<version>.json` and mark the spec verified only after
   checking it against the documentation.
5. Set `FVU_VERSION` to match the spec file name.

The application records the jar SHA-256 and the version from the jar manifest on every run.

## Deployment (single server)

```bash
cp .env.example .env          # set POSTGRES_PASSWORD, ENCRYPTION_KEY, SECURE_COOKIES=true
mkdir -p fvu deploy/certs     # place fvu.jar in ./fvu and TLS certificates in ./deploy/certs
docker compose up -d --build
docker compose exec app node dist/scripts/create-admin.js   # with ADMIN_* variables set
```

Schedule `scripts/backup.sh` (for example nightly with cron). Encrypt the backup before it leaves the server.
Keep an offline copy of `ENCRYPTION_KEY`. Without it, stored PAN values cannot be recovered.

## Security notes
- The FVU runs in a fresh 0700 temporary directory, removed after each run. The input file is overwritten before deletion
  (best effort: copy-on-write or journaling file systems may keep old blocks).
- Application logs contain no request payloads and no PAN values. Unexpected errors are logged by type only.
- `SECURE_COOKIES=true` is required behind HTTPS. Nginx sends HSTS and security headers.
- Secrets live only in `.env` (git-ignored) or the container environment.

## Layout

```
src/
  config.ts                  environment configuration
  db/                        pool, migrations (001_init.sql), migrate runner
  lib/                       crypto, validators, money (paise), csv
  tds/                       versioned rule sets, pure calculation engine
  spec/etds.ts               spec loader, verification gate, statement renderer
  services/                  ledger (DB operations), appValidation (pure),
                             statement (record contexts), fvu (official adapter), packaging (ZIP), audit
  middleware/                session/CSRF/RBAC, error mapping
  routes/                    auth and company-scoped API
  scripts/create-admin.ts
specs/26Q/fvu-9.5.json       generated spec from the official 26Q v7.8 layout (UNVERIFIED until FVU validation)
public/                      operator console
deploy/                      Nginx config, proxy include
scripts/backup.sh            database and data backup
tests/                       unit, pipeline (FVU harness), integration
docs/API.md                  API reference
```
