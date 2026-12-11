import fs from 'node:fs';
import path from 'node:path';
const { readFileSync } = fs;
import { Router, Request, Response } from 'express';
import express from 'express';
import ExcelJS from 'exceljs';
import { pool } from '../db/pool';
import { config } from '../config';
import { requireUser, requireCsrf, requireCompany } from '../middleware/auth';
import { audit } from '../services/audit';
import * as L from '../services/ledger';
import { DomainError } from '../services/ledger';
import { parseCsv } from '../lib/csv';
import { validateReturn } from '../services/appValidation';
import { loadSpec, assertVerified, SpecNotVerifiedError, RenderError } from '../spec/etds';
import { renderReturn } from '../services/statement';
import { runFvu, checkAvailability } from '../services/fvu';
import { buildFilingZip } from '../services/packaging';
import { createUser } from './auth';
import { sha256Hex } from '../lib/crypto';

export const apiRouter = Router();

/** Route parameters are always single strings for these paths. */
const P = (req: Request) => req.params as Record<string, string>;
const FVU_VERSION = process.env.FVU_VERSION || '9.5';
const FORM = '26Q';

apiRouter.use(requireUser, requireCsrf);

const ok = (res: Response, body: unknown, status = 200) => res.status(status).json(body);
const qInt = (v: unknown): number | undefined => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
const qFy = (v: unknown, dflt: string): string => (typeof v === 'string' && /^\d{4}-\d{2}$/.test(v) ? v : dflt);

/** Loads a return's data and runs the application-level checks on it. Shared by the GET, validate and FVU routes. */
async function validateForReturn(companyId: string, ret: { id: string; financial_year: string; quarter: number }) {
  const data = await L.loadReturnData(companyId, ret.financial_year, ret.quarter);
  const validation = validateReturn({
    financialYear: ret.financial_year,
    quarter: ret.quarter,
    company: {
      name: data.company.name, tan: data.company.tan, pan: data.company.pan, addressLine1: data.company.addressLine1,
      city: data.company.city, stateCode: data.company.stateCode, pinCode: data.company.pinCode, email: data.company.email,
      phone: data.company.phone, responsiblePersonName: data.company.responsiblePersonName,
      responsiblePersonPan: data.company.responsiblePersonPan, designation: data.company.designation, mobile: data.company.mobile,
      responsibleAddress: data.company.responsibleAddress,
    },
    deductees: data.deductees.map((d) => ({ id: d.id, name: d.name, panAvailable: d.panAvailable, pan: d.pan })),
    transactions: data.transactions,
    challans: data.challans,
  });
  return { data, validation };
}


// ------------------------------------------------------------- companies & users

apiRouter.get('/companies', async (req, res, next) => {
  try { ok(res, await L.listCompaniesFor(req.user!.id, req.user!.isSuperAdmin)); } catch (e) { next(e); }
});

apiRouter.post('/companies', async (req, res, next) => {
  try {
    if (!req.user!.isSuperAdmin) return void res.status(403).json({ error: 'Only a super admin can create companies' });
    const c = await L.createCompany(req.body ?? {}, req.user!.id);
    await audit({ userId: req.user!.id, companyId: c.id, action: 'company_created', entity: 'company', entityId: c.id });
    ok(res, c, 201);
  } catch (e) { next(e); }
});

apiRouter.get('/companies/:companyId', requireCompany('read'), async (req, res, next) => {
  try { ok(res, await L.getCompany(P(req).companyId)); } catch (e) { next(e); }
});

apiRouter.put('/companies/:companyId', requireCompany('admin'), async (req, res, next) => {
  try {
    const c = await L.updateCompany(P(req).companyId, req.body ?? {});
    await audit({ userId: req.user!.id, companyId: c.id, action: 'company_updated', entity: 'company', entityId: c.id, details: { fields: Object.keys(req.body ?? {}) } });
    ok(res, c);
  } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/members', requireCompany('admin'), async (req, res, next) => {
  try {
    const { email, fullName, password, role } = req.body ?? {};
    if (!['company_admin', 'accountant', 'reviewer', 'read_only'].includes(role)) throw new DomainError('Invalid role');
    let userRow = (await pool.query('SELECT id FROM users WHERE email = $1', [String(email ?? '').trim().toLowerCase()])).rows[0];
    if (!userRow) {
      if (!fullName || !password) throw new DomainError('New users need a full name and an initial password (min 12 characters)');
      userRow = { id: await createUser(email, fullName, password, false) };
    }
    await pool.query(
      `INSERT INTO user_company_roles (user_id, company_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (user_id, company_id) DO UPDATE SET role = EXCLUDED.role`,
      [userRow.id, res.locals.companyId, role],
    );
    await audit({ userId: req.user!.id, companyId: res.locals.companyId, action: 'member_set', entity: 'user', entityId: userRow.id, details: { role } });
    ok(res, { userId: userRow.id, role }, 201);
  } catch (e) { next(e); }
});

apiRouter.post('/users', async (req, res, next) => {
  try {
    if (!req.user!.isSuperAdmin) return void res.status(403).json({ error: 'Only a super admin can create users' });
    const { email, fullName, password } = req.body ?? {};
    const id = await createUser(String(email ?? ''), String(fullName ?? ''), String(password ?? ''), false);
    await audit({ userId: req.user!.id, action: 'user_created', entity: 'user', entityId: id });
    ok(res, { id }, 201);
  } catch (e) { next(e); }
});

apiRouter.get('/companies/:companyId/dashboard', requireCompany('read'), async (req, res, next) => {
  try {
    const company = await L.getCompany(P(req).companyId);
    const fy = qFy(req.query.fy, company.financialYear);
    const quarter = qInt(req.query.quarter) ?? null;
    ok(res, await L.dashboardSummary(P(req).companyId, fy, quarter, String(req.query.form ?? FORM)));
  } catch (e) { next(e); }
});

apiRouter.get('/companies/:companyId/audit', requireCompany('admin'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.id, a.at, a.action, a.entity, a.entity_id, a.details, u.email AS user_email
         FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.company_id = $1 ORDER BY a.at DESC LIMIT 200`, [res.locals.companyId]);
    ok(res, rows);
  } catch (e) { next(e); }
});

// ------------------------------------------------------------- deductees

apiRouter.get('/companies/:companyId/deductees', requireCompany('read'), async (req, res, next) => {
  try { ok(res, await L.listDeductees(P(req).companyId, typeof req.query.q === 'string' ? req.query.q : undefined)); } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/deductees', requireCompany('write'), async (req, res, next) => {
  try {
    const id = await L.createDeductee(P(req).companyId, req.body ?? {});
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'deductee_created', entity: 'deductee', entityId: id });
    ok(res, { id }, 201);
  } catch (e) { next(e); }
});

apiRouter.delete('/companies/:companyId/deductees/:id', requireCompany('write'), async (req, res, next) => {
  try {
    await L.deleteDeductee(P(req).companyId, P(req).id);
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'deductee_deleted', entity: 'deductee', entityId: P(req).id });
    ok(res, { ok: true });
  } catch (e) { next(e); }
});

const DEDUCTEE_HEADERS = ['name', 'pan', 'deductee_type', 'deductee_category'];

apiRouter.post('/companies/:companyId/deductees/import', requireCompany('write'), express.text({ type: ['text/csv', 'text/plain'], limit: config.maxUploadBytes }), async (req, res, next) => {
  try {
    if (typeof req.body !== 'string' || !req.body.trim()) throw new DomainError('Send the CSV file as the request body (text/csv)');
    const rows = parseCsv(req.body.replace(/^﻿/, ''));
    if (rows.length < 2) throw new DomainError('The file has no data rows');
    if (rows.length > 5001) throw new DomainError('Import at most 5000 rows at a time');
    const header = rows[0].map((h) => h.trim().toLowerCase());
    if (DEDUCTEE_HEADERS.some((h) => !header.includes(h))) throw new DomainError(`Header must contain: ${DEDUCTEE_HEADERS.join(', ')}`);
    const idx = Object.fromEntries(DEDUCTEE_HEADERS.map((h) => [h, header.indexOf(h)]));
    const created: string[] = [];
    const errors: { row: number; error: string }[] = [];
    for (let r = 1; r < rows.length; r++) {
      const cells = rows[r];
      try {
        const id = await L.createDeductee(P(req).companyId, {
          name: cells[idx.name] ?? '', pan: (cells[idx.pan] ?? '').trim() || null,
          deducteeType: (cells[idx.deductee_type] ?? '').trim().toLowerCase(),
          deducteeCategory: (cells[idx.deductee_category] ?? '').trim() || undefined,
        });
        created.push(id);
      } catch (e) {
        errors.push({ row: r + 1, error: (e as Error).message });
      }
    }
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'deductees_imported', entity: 'deductee', details: { created: created.length, rejected: errors.length } });
    ok(res, { created: created.length, rejected: errors.length, errors });
  } catch (e) { next(e); }
});

apiRouter.get('/deductees/template.xlsx', async (_req, res, next) => {
  try {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Deductees');
    ws.addRow(DEDUCTEE_HEADERS);
    ws.addRow(['Example Contractor Pvt Ltd', 'ABCCE1234F', 'company', '']);
    ws.getRow(1).font = { bold: true };
    ws.columns.forEach((c) => { c.width = 28; });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="deductee-template.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { next(e); }
});

apiRouter.get('/deductees/template.csv', (_req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="deductee-template.csv"');
  res.send(`${DEDUCTEE_HEADERS.join(',')}\r\nExample Contractor Pvt Ltd,ABCCE1234F,company,\r\n`);
});

// ------------------------------------------------------------- transactions

apiRouter.get('/companies/:companyId/transactions', requireCompany('read'), async (req, res, next) => {
  try { ok(res, await L.listTransactions(P(req).companyId, typeof req.query.fy === 'string' ? req.query.fy : undefined, qInt(req.query.quarter))); } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/transactions/preview', requireCompany('read'), async (req, res, next) => {
  try { ok(res, await L.previewCalculation(P(req).companyId, req.body ?? {})); } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/transactions', requireCompany('write'), async (req, res, next) => {
  try {
    const r = await L.createTransaction(P(req).companyId, req.body ?? {}, req.user!.id);
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'transaction_created', entity: 'transaction', entityId: r.id, details: { overridden: Boolean(req.body?.override) } });
    ok(res, r, 201);
  } catch (e) { next(e); }
});

apiRouter.delete('/companies/:companyId/transactions/:id', requireCompany('write'), async (req, res, next) => {
  try {
    await L.deleteTransaction(P(req).companyId, P(req).id);
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'transaction_deleted', entity: 'transaction', entityId: P(req).id });
    ok(res, { ok: true });
  } catch (e) { next(e); }
});

// ------------------------------------------------------------- challans

apiRouter.get('/companies/:companyId/challans', requireCompany('read'), async (req, res, next) => {
  try { ok(res, await L.listChallans(P(req).companyId)); } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/challans', requireCompany('write'), async (req, res, next) => {
  try {
    const id = await L.createChallan(P(req).companyId, req.body ?? {});
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'challan_created', entity: 'challan', entityId: id });
    ok(res, { id }, 201);
  } catch (e) { next(e); }
});

apiRouter.delete('/companies/:companyId/challans/:id', requireCompany('write'), async (req, res, next) => {
  try {
    await L.deleteChallan(P(req).companyId, P(req).id);
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'challan_deleted', entity: 'challan', entityId: P(req).id });
    ok(res, { ok: true });
  } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/challans/:id/allocations', requireCompany('write'), async (req, res, next) => {
  try {
    const r = await L.allocateChallan(P(req).companyId, P(req).id, String(req.body?.transactionId ?? ''), req.body?.amount);
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'challan_allocated', entity: 'allocation', entityId: r.id });
    ok(res, r, 201);
  } catch (e) { next(e); }
});

apiRouter.delete('/companies/:companyId/allocations/:id', requireCompany('write'), async (req, res, next) => {
  try {
    await L.removeAllocation(P(req).companyId, P(req).id);
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'allocation_removed', entity: 'allocation', entityId: P(req).id });
    ok(res, { ok: true });
  } catch (e) { next(e); }
});

// ------------------------------------------------------------- returns

apiRouter.post('/companies/:companyId/returns', requireCompany('write'), async (req, res, next) => {
  try {
    const r = await L.getOrCreateReturn(P(req).companyId, String(req.body?.financialYear ?? ''), Number(req.body?.quarter), String(req.body?.form ?? FORM), String(req.body?.statementType ?? 'regular'));
    ok(res, r, 201);
  } catch (e) { next(e); }
});

apiRouter.get('/companies/:companyId/returns/:returnId', requireCompany('read'), async (req, res, next) => {
  try {
    const ret = await L.getReturn(P(req).companyId, P(req).returnId);
    const { data, validation } = await validateForReturn(P(req).companyId, ret);
    const fvuRuns = await pool.query(
      `SELECT id, status, message, exit_code, fvu_version, started_at, finished_at FROM fvu_runs WHERE return_id = $1 ORDER BY started_at DESC LIMIT 10`, [ret.id]);
    const fvuAvailability = checkAvailability();
    ok(res, {
      ...ret, validation, fvuRuns: fvuRuns.rows, transactionCount: data.transactions.length,
      fvuAvailability: { available: fvuAvailability.available, reason: fvuAvailability.reason, jarVersion: fvuAvailability.jarVersion },
    });
  } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/returns/:returnId/validate', requireCompany('validate'), async (req, res, next) => {
  try {
    const ret = await L.getReturn(P(req).companyId, P(req).returnId);
    const { validation: v } = await validateForReturn(P(req).companyId, ret);
    if (v.errorCount === 0 && !v.nilCandidate) await L.setReturnStatus(ret.id, 'app_validated');
    else if (v.errorCount > 0) await L.setReturnStatus(ret.id, 'draft');
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'app_validation_run', entity: 'return', entityId: ret.id, details: { errors: v.errorCount, warnings: v.warningCount } });
    ok(res, v);
  } catch (e) { next(e); }
});

/** Loads the spec, runs the official FVU for the current data and records the attempt. The gate order matters. */
apiRouter.post('/companies/:companyId/returns/:returnId/fvu', requireCompany('generate'), async (req, res, next) => {
  try {
    const companyId = P(req).companyId;
    const ret = await L.getReturn(companyId, P(req).returnId);
    const { data, validation: v } = await validateForReturn(companyId, ret);
    if (data.transactions.length === 0) throw new DomainError('No TDS transactions in this quarter: file a NIL statement through TRACES instead of a ZIP', 422);
    if (v.errorCount > 0) return void res.status(422).json({ error: 'Fix application-level errors before official validation', validation: v });

    const runIns = async (status: string, message: string, extra: Record<string, unknown> = {}) => {
      const r = await pool.query(
        `INSERT INTO fvu_runs (return_id, status, input_sha256, message, fvu_version, exit_code, finished_at)
         VALUES ($1,$2,$3,$4,$5,$6,now()) RETURNING id`,
        [ret.id, status, String(extra.inputSha256 ?? ''), message, extra.fvuVersion ?? null, extra.exitCode ?? null]);
      return r.rows[0].id as string;
    };

    let spec;
    try {
      spec = loadSpec(FORM, FVU_VERSION);
      assertVerified(spec);
    } catch (e) {
      if (e instanceof SpecNotVerifiedError) {
        await runIns('blocked', e.message);
        await audit({ userId: req.user!.id, companyId, action: 'fvu_blocked', entity: 'return', entityId: ret.id, details: { reason: 'spec_not_verified' } });
        return void res.status(409).json({ status: 'blocked', error: e.message });
      }
      throw e;
    }
    if (!spec.inputFileName) throw new DomainError('Spec is missing inputFileName', 500);

    let rendered;
    try {
      rendered = renderReturn(spec, data);
    } catch (e) {
      if (e instanceof RenderError) return void res.status(422).json({ error: 'The statement has field-level errors', issues: e.issues });
      throw e;
    }
    const content = Buffer.from(rendered.content, spec.encoding);
    const inputSha = sha256Hex(content);
    const fileName = spec.inputFileName
      .replace('{tan}', data.company.tan).replace('{fy}', ret.financial_year).replace('{quarter}', String(ret.quarter)).replace('{form}', FORM);

    const result = await runFvu(spec, { fileName, content });
    const logDir = path.join(config.dataDir, 'logs');
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const runRow = await pool.query(
      `INSERT INTO fvu_runs (return_id, status, fvu_jar_sha256, fvu_version, input_sha256, output_sha256, exit_code, message, log_path, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,now()) RETURNING id`,
      [ret.id, result.status, result.jarSha256, result.fvuVersion, inputSha, result.fvuSha256, result.exitCode, result.message],
    );
    const runId: string = runRow.rows[0].id;
    const logPath = path.join(logDir, `${runId}.log`);
    fs.writeFileSync(logPath, result.log, { mode: 0o600 });
    let outputPath: string | null = null;
    if (result.status === 'validated' && result.fvuBytes) {
      const outDir = path.join(config.dataDir, 'fvu');
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
      outputPath = path.join(outDir, `${runId}.fvu`);
      fs.writeFileSync(outputPath, result.fvuBytes, { mode: 0o600 });
    }
    await pool.query('UPDATE fvu_runs SET log_path = $2, output_path = $3 WHERE id = $1', [runId, logPath, outputPath]);
    const newStatus = result.status === 'validated' ? 'fvu_validated' : result.status === 'blocked' ? ret.status : 'fvu_failed';
    await L.setReturnStatus(ret.id, newStatus);
    await audit({ userId: req.user!.id, companyId, action: 'fvu_run', entity: 'return', entityId: ret.id, details: { status: result.status, runId } });
    ok(res, { runId, status: result.status, message: result.message, errors: result.errors, fvuFileName: result.fvuFileName, fvuSha256: result.fvuSha256 }, result.status === 'validated' ? 200 : 422);
  } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/returns/:returnId/zip', requireCompany('generate'), async (req, res, next) => {
  try {
    const companyId = P(req).companyId;
    const ret = await L.getReturn(companyId, P(req).returnId);
    const { rows } = await pool.query(`SELECT * FROM fvu_runs WHERE return_id = $1 ORDER BY started_at DESC LIMIT 1`, [ret.id]);
    const run = rows[0];
    if (!run || run.status !== 'validated' || !run.output_path) {
      throw new DomainError('ZIP is available only after the latest official FVU run has succeeded', 409);
    }
    // The statement must still match what FVU validated. Re-render and compare the input hash.
    const data = await L.loadReturnData(companyId, ret.financial_year, ret.quarter);
    const spec = loadSpec(FORM, FVU_VERSION);
    assertVerified(spec);
    const content = Buffer.from(renderReturn(spec, data).content, spec.encoding);
    if (sha256Hex(content) !== run.input_sha256) {
      throw new DomainError('Data changed after the last official validation. Run FVU validation again before generating the ZIP.', 409);
    }
    const fvuBytes = readFileSync(run.output_path);
    if (sha256Hex(fvuBytes) !== run.output_sha256) throw new DomainError('Stored FVU output failed its checksum; regenerate validation', 500);

    const pkg = await buildFilingZip(
      { status: 'validated', message: '', exitCode: run.exit_code, fvuFileName: `${data.company.tan}_${ret.financial_year}_Q${ret.quarter}.fvu`, fvuBytes, fvuSha256: run.output_sha256, errors: [], log: '', fvuVersion: run.fvu_version, jarSha256: run.fvu_jar_sha256 },
      `${data.company.tan}_${FORM}_${ret.financial_year}_Q${ret.quarter}`,
    );
    const ins = await pool.query(
      `INSERT INTO filing_packages (return_id, fvu_run_id, zip_name, zip_path, zip_sha256, fvu_sha256, size_bytes)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [ret.id, run.id, pkg.zipName, pkg.zipPath, pkg.zipSha256, run.output_sha256, pkg.sizeBytes],
    );
    await L.setReturnStatus(ret.id, 'zip_generated');
    await audit({ userId: req.user!.id, companyId, action: 'zip_generated', entity: 'package', entityId: ins.rows[0].id });
    ok(res, { id: ins.rows[0].id, zipName: pkg.zipName, zipSha256: pkg.zipSha256, sizeBytes: pkg.sizeBytes, fvuSha256: run.output_sha256, fvuValidatedAt: run.finished_at, entries: pkg.entries }, 201);
  } catch (e) { next(e); }
});

apiRouter.get('/companies/:companyId/packages/:packageId/download', requireCompany('read'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.* FROM filing_packages p JOIN tds_returns r ON r.id = p.return_id WHERE p.id = $1 AND r.company_id = $2`,
      [P(req).packageId, P(req).companyId]);
    const p = rows[0];
    if (!p) throw new DomainError('Package not found', 404);
    const bytes = readFileSync(p.zip_path);
    if (sha256Hex(bytes) !== p.zip_sha256) throw new DomainError('Package checksum mismatch: regenerate the ZIP', 500);
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'package_downloaded', entity: 'package', entityId: p.id });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${p.zip_name}"`);
    res.setHeader('X-Package-SHA256', p.zip_sha256);
    res.send(bytes);
  } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/returns/:returnId/filing', requireCompany('file'), async (req, res, next) => {
  try {
    const ret = await L.getReturn(P(req).companyId, P(req).returnId);
    const token = String(req.body?.filingToken ?? '').trim();
    const ack = String(req.body?.acknowledgementNo ?? '').trim();
    if (!/^[A-Za-z0-9-]{4,40}$/.test(token)) throw new DomainError('Enter the token number from the portal acknowledgement');
    await pool.query(`UPDATE tds_returns SET status = 'filed', filing_token = $2, acknowledgement_no = $3, updated_at = now() WHERE id = $1`, [ret.id, token, ack || null]);
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'filing_recorded', entity: 'return', entityId: ret.id });
    ok(res, { ok: true });
  } catch (e) { next(e); }
});

