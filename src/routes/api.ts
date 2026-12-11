import fs from 'node:fs';
import path from 'node:path';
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
import { validateForReturn, latestRunFor } from '../services/returnValidation';
import { loadSpec, assertVerified } from '../spec/etds';
import { renderReturn, todayIso } from '../services/statement';
import { checkAvailability } from '../services/fvu';
import { buildFilingZip } from '../services/packaging';
import { executeFvuRun, createQueuedRun, FORM, FVU_VERSION } from '../services/fvuPipeline';
import { queueEnabled, enqueueFvuRun } from '../jobs/fvuQueue';
import { encryptBytes, decryptBytes } from '../lib/crypto';
import { parseRupees } from '../lib/money';
import { validateTan, validateFinancialYear, parseIsoDate, financialYearForDate, quarterForDate } from '../lib/validators';
import { REPORT_TYPES, ReportType, buildTable, buildBinaryReport, toCsv, toJson, toXlsx, toPdf } from '../services/reports';
import { classifyQuarter, statementDueDate } from '../tds/compliance';

const unwrapV = <T extends { ok: boolean }>(r: T & { error?: string }): string => {
  if (!r.ok) throw new DomainError(r.error ?? 'Invalid value');
  return (r as unknown as { value: string }).value;
};
import { createUser } from './auth';
import { FORMS } from '../forms/registry';
import { sha256Hex } from '../lib/crypto';

export const apiRouter = Router();

/** Route parameters are always single strings for these paths. */
const P = (req: Request) => req.params as Record<string, string>;

apiRouter.use(requireUser, requireCsrf);

const ok = (res: Response, body: unknown, status = 200) => res.status(status).json(body);
const qInt = (v: unknown): number | undefined => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
const qFy = (v: unknown, dflt: string): string => (typeof v === 'string' && /^\d{4}-\d{2}$/.test(v) ? v : dflt);



// ------------------------------------------------------------- companies & users

apiRouter.get('/forms', (_req, res) => { ok(res, FORMS); });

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

/** Starts official validation. Inline when no REDIS_URL is set; otherwise queued and processed by the worker. */
apiRouter.post('/companies/:companyId/returns/:returnId/fvu', requireCompany('generate'), async (req, res, next) => {
  try {
    const companyId = P(req).companyId;
    const ret = await L.getReturn(companyId, P(req).returnId);
    if (queueEnabled()) {
      const runId = await createQueuedRun(ret.id, null);
      await enqueueFvuRun({ companyId, returnId: ret.id, userId: req.user!.id, runId });
      return void ok(res, { runId, status: 'queued', message: 'Official validation queued' }, 202);
    }
    const r = await executeFvuRun({ companyId, returnId: ret.id, userId: req.user!.id });
    ok(res, r.body, r.httpStatus);
  } catch (e) { next(e); }
});

apiRouter.get('/companies/:companyId/returns/:returnId/fvu-runs/:runId', requireCompany('read'), async (req, res, next) => {
  try {
    const ret = await L.getReturn(P(req).companyId, P(req).returnId);
    const { rows } = await pool.query(
      `SELECT id, status, message, exit_code, fvu_version, fvu_jar_sha256, input_sha256, output_sha256, job_id, started_at, finished_at
         FROM fvu_runs WHERE id = $1 AND return_id = $2`, [P(req).runId, ret.id]);
    if (!rows[0]) throw new DomainError('FVU run not found', 404);
    ok(res, rows[0]);
  } catch (e) { next(e); }
});

/** The FVU log holds the messages FVU printed. It is encrypted at rest and decrypted only for validators and admins. */
apiRouter.get('/companies/:companyId/returns/:returnId/fvu-runs/:runId/log', requireCompany('validate'), async (req, res, next) => {
  try {
    const ret = await L.getReturn(P(req).companyId, P(req).returnId);
    const { rows } = await pool.query('SELECT log_path FROM fvu_runs WHERE id = $1 AND return_id = $2', [P(req).runId, ret.id]);
    if (!rows[0]?.log_path || !fs.existsSync(rows[0].log_path)) throw new DomainError('No log for this run', 404);
    const text = decryptBytes(fs.readFileSync(rows[0].log_path, 'utf8')).toString('utf8');
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'fvu_log_viewed', entity: 'fvu_run', entityId: P(req).runId });
    res.type('text/plain').send(text);
  } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/returns/:returnId/zip', requireCompany('generate'), async (req, res, next) => {
  try {
    const companyId = P(req).companyId;
    const ret = await L.getReturn(companyId, P(req).returnId);
    const run = await latestRunFor(ret.id);
    if (!run || run.status !== 'validated' || !run.output_path) {
      throw new DomainError('ZIP is available only after the latest official FVU run has succeeded', 409);
    }
    // The statement must still match what FVU validated. Re-render and compare the input hash.
    const data = await L.loadReturnData(companyId, ret.financial_year, ret.quarter);
    const spec = loadSpec(FORM, FVU_VERSION);
    assertVerified(spec);
    // Re-render with the file date of the validated run, so the content hash matches the validated input.
    const content = Buffer.from(renderReturn(spec, data, run.file_date ?? todayIso()).content, spec.encoding);
    if (sha256Hex(content) !== run.input_sha256) {
      throw new DomainError('Data changed after the last official validation. Run FVU validation again before generating the ZIP.', 409);
    }
    const fvuBytes = decryptBytes(fs.readFileSync(run.output_path, 'utf8'));
    if (sha256Hex(fvuBytes) !== run.output_sha256) throw new DomainError('Stored FVU output failed its checksum; regenerate validation', 500);

    const fvuFileName = `${data.company.tan}_${ret.financial_year}_Q${ret.quarter}.fvu`;
    const pkg = buildFilingZip(
      { status: 'validated', message: '', exitCode: run.exit_code, fvuFileName, fvuBytes, fvuSha256: run.output_sha256, errors: [], log: '', fvuVersion: run.fvu_version, jarSha256: run.fvu_jar_sha256 },
      `${data.company.tan}_${FORM}_${ret.financial_year}_Q${ret.quarter}`,
    );
    const dir = path.join(config.dataDir, 'packages');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const ins = await pool.query(
      `INSERT INTO filing_packages (return_id, fvu_run_id, zip_name, zip_path, zip_sha256, fvu_sha256, size_bytes)
       VALUES ($1,$2,$3,'pending',$4,$5,$6) RETURNING id`,
      [ret.id, run.id, pkg.zipName, pkg.zipSha256, run.output_sha256, pkg.sizeBytes],
    );
    const zipPath = path.join(dir, `${ins.rows[0].id}.zip.enc`);
    fs.writeFileSync(zipPath, encryptBytes(pkg.bytes), { mode: 0o600 });
    await pool.query('UPDATE filing_packages SET zip_path = $2 WHERE id = $1', [ins.rows[0].id, zipPath]);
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
    const bytes = decryptBytes(fs.readFileSync(p.zip_path, 'utf8'));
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


// ------------------------------------------------------------- deductee import (Excel)

apiRouter.post('/companies/:companyId/deductees/import-xlsx', requireCompany('write'),
  express.raw({ type: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream'], limit: config.maxUploadBytes }),
  async (req, res, next) => {
    try {
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length < 4 || body.subarray(0, 2).toString() !== 'PK') {
        throw new DomainError('Send an .xlsx file as the request body');
      }
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(body as unknown as ArrayBuffer);
      const ws = wb.worksheets[0];
      if (!ws) throw new DomainError('The workbook has no sheets');
      const cellText = (v: unknown) => (v && typeof v === 'object' && 'text' in (v as object) ? String((v as { text: unknown }).text) : String(v ?? ''));
      const header = (ws.getRow(1).values as unknown[]).slice(1).map((v) => cellText(v).trim().toLowerCase());
      if (DEDUCTEE_HEADERS.some((h) => !header.includes(h))) throw new DomainError(`Header row must contain: ${DEDUCTEE_HEADERS.join(', ')}`);
      if (ws.rowCount > 5001) throw new DomainError('Import at most 5000 rows at a time');
      const idx = Object.fromEntries(DEDUCTEE_HEADERS.map((h) => [h, header.indexOf(h)]));
      const created: string[] = [];
      const errors: { row: number; error: string }[] = [];
      for (let r = 2; r <= ws.rowCount; r++) {
        const cells = (ws.getRow(r).values as unknown[]).slice(1);
        if (cells.every((c) => cellText(c).trim() === '')) continue;
        try {
          const id = await L.createDeductee(P(req).companyId, {
            name: cellText(cells[idx.name]), pan: cellText(cells[idx.pan]).trim() || null,
            deducteeType: cellText(cells[idx.deductee_type]).trim().toLowerCase(),
            deducteeCategory: cellText(cells[idx.deductee_category]).trim() || undefined,
          });
          created.push(id);
        } catch (e) {
          errors.push({ row: r, error: (e as Error).message });
        }
      }
      await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'deductees_imported', entity: 'deductee', details: { source: 'xlsx', created: created.length, rejected: errors.length } });
      ok(res, { created: created.length, rejected: errors.length, errors });
    } catch (e) { next(e); }
  });

// ------------------------------------------------------------- challan reconciliation (uploaded list, not the CSI file)

apiRouter.post('/companies/:companyId/challans/reconcile', requireCompany('read'), express.text({ type: ['text/csv', 'text/plain'], limit: config.maxUploadBytes }), async (req, res, next) => {
  try {
    if (typeof req.body !== 'string' || !req.body.trim()) throw new DomainError('Send the challan list as CSV (text/csv)');
    const rows = parseCsv(req.body.replace(/^﻿/, ''));
    const want = ['bsr_code', 'serial_no', 'deposit_date', 'amount'];
    const header = rows[0].map((h) => h.trim().toLowerCase());
    if (want.some((h) => !header.includes(h))) throw new DomainError(`Header must contain: ${want.join(', ')}`);
    const idx = Object.fromEntries(want.map((h) => [h, header.indexOf(h)]));
    const ledger = await L.listChallans(P(req).companyId);
    const key = (bsr: string, serial: string, date: string) => `${bsr}|${serial.replace(/^0+/, '')}|${date}`;
    const ledgerMap = new Map(ledger.map((c) => [key(c.bsrCode, c.serialNo, c.depositDate), c]));
    const seen = new Set<string>();
    const matched: unknown[] = [];
    const mismatched: unknown[] = [];
    const missingInLedger: unknown[] = [];
    for (const row of rows.slice(1)) {
      const bsr = (row[idx.bsr_code] ?? '').trim();
      const serial = (row[idx.serial_no] ?? '').trim();
      const date = (row[idx.deposit_date] ?? '').trim();
      const amt = parseRupees((row[idx.amount] ?? '').trim());
      const k = key(bsr, serial, date);
      const c = ledgerMap.get(k);
      seen.add(k);
      if (!c) { missingInLedger.push({ bsr, serial, date }); continue; }
      if (!amt.ok || amt.paise !== c.totalPaise) mismatched.push({ bsr, serial, date, fileAmount: row[idx.amount], ledgerAmount: c.totalPaise / 100 });
      else matched.push({ bsr, serial, date, amount: c.totalPaise / 100 });
    }
    const missingInFile = ledger.filter((c) => !seen.has(key(c.bsrCode, c.serialNo, c.depositDate)))
      .map((c) => ({ bsr: c.bsrCode, serial: c.serialNo, date: c.depositDate, amount: c.totalPaise / 100 }));
    ok(res, { summary: { matched: matched.length, amountMismatch: mismatched.length, missingInLedger: missingInLedger.length, missingInFile: missingInFile.length }, matched, mismatched, missingInLedger, missingInFile });
  } catch (e) { next(e); }
});

// ------------------------------------------------------------- TDS deducted by customers (receivables)

apiRouter.get('/companies/:companyId/receivables', requireCompany('read'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM tds_receivables WHERE company_id=$1 AND ($2::text IS NULL OR financial_year=$2) AND ($3::int IS NULL OR quarter=$3) ORDER BY receipt_date NULLS LAST, customer_name`,
      [P(req).companyId, typeof req.query.fy === 'string' ? req.query.fy : null, qInt(req.query.quarter) ?? null]);
    ok(res, rows.map((x) => ({ id: x.id, customerName: x.customer_name, customerTan: x.customer_tan, financialYear: x.financial_year, quarter: x.quarter, section: x.section, receiptDate: x.receipt_date, grossPaise: x.gross_amount_paise, tdsPaise: x.tds_amount_paise, certificateNo: x.certificate_no })));
  } catch (e) { next(e); }
});

apiRouter.post('/companies/:companyId/receivables', requireCompany('write'), async (req, res, next) => {
  try {
    const b = req.body ?? {};
    const name = String(b.customerName ?? '').trim();
    if (!name) throw new DomainError('Customer name is mandatory');
    const tan = b.customerTan ? validateTan(b.customerTan) : null;
    if (tan && !tan.ok) throw new DomainError(tan.error);
    const gross = parseRupees(b.grossAmount);
    const tds = parseRupees(b.tdsAmount);
    if (!gross.ok) throw new DomainError(`Gross amount: ${gross.error}`);
    if (!tds.ok) throw new DomainError(`TDS amount: ${tds.error}`);
    if (tds.paise > gross.paise) throw new DomainError('TDS cannot exceed the gross amount');
    const fy = unwrapV(validateFinancialYear(b.financialYear));
    const quarter = Number(b.quarter);
    if (![1, 2, 3, 4].includes(quarter)) throw new DomainError('Quarter must be 1 to 4');
    let receiptDate: string | null = null;
    if (b.receiptDate) {
      receiptDate = unwrapV(parseIsoDate(b.receiptDate));
      if (financialYearForDate(receiptDate) !== fy || quarterForDate(receiptDate) !== quarter) {
        throw new DomainError('Receipt date does not fall in the stated financial year and quarter');
      }
    }
    const ins = await pool.query(
      `INSERT INTO tds_receivables (company_id, customer_name, customer_tan, financial_year, quarter, section, receipt_date, gross_amount_paise, tds_amount_paise, certificate_no, remarks)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [P(req).companyId, name, tan?.ok ? tan.value : null, fy, quarter, b.section ? String(b.section).trim() : null, receiptDate,
        gross.paise, tds.paise, b.certificateNo ? String(b.certificateNo).trim() : null, b.remarks ? String(b.remarks).trim() : null]);
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'receivable_created', entity: 'receivable', entityId: ins.rows[0].id });
    ok(res, { id: ins.rows[0].id }, 201);
  } catch (e) { next(e); }
});

apiRouter.delete('/companies/:companyId/receivables/:id', requireCompany('write'), async (req, res, next) => {
  try {
    const r = await pool.query('DELETE FROM tds_receivables WHERE id=$1 AND company_id=$2', [P(req).id, P(req).companyId]);
    if (!r.rowCount) throw new DomainError('Entry not found', 404);
    await audit({ userId: req.user!.id, companyId: P(req).companyId, action: 'receivable_deleted', entity: 'receivable', entityId: P(req).id });
    ok(res, { ok: true });
  } catch (e) { next(e); }
});

// ------------------------------------------------------------- compliance: deadlines, NIL classification, interest and fees

apiRouter.get('/companies/:companyId/compliance', requireCompany('read'), async (req, res, next) => {
  try {
    const companyId = P(req).companyId;
    const company = await L.getCompany(companyId);
    const fy = qFy(req.query.fy, company.financialYear);
    const asOf = typeof req.query.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf) ? req.query.asOf : todayIst();
    const quarters = [];
    for (const q of [1, 2, 3, 4]) {
      const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS n, COALESCE(SUM(tds_paise),0)::bigint AS tds, COALESCE(SUM(total_tax_paise),0)::bigint AS tot, COALESCE(SUM(deposited_paise),0)::bigint AS dep
           FROM tds_transactions WHERE company_id=$1 AND financial_year=$2 AND quarter=$3`, [companyId, fy, q]);
      const x = rows[0];
      const due = statementDueDate(fy, q);
      const cls = classifyQuarter({ transactionCount: x.n, tdsPaise: Number(x.tds), totalTaxPaise: Number(x.tot), depositedPaise: Number(x.dep) });
      quarters.push({ quarter: q, dueDate: due, daysToDue: daysBetweenIso(asOf, due), overdue: asOf > due, transactions: x.n, tdsPaise: Number(x.tds), outstandingPaise: Number(x.tot) - Number(x.dep), ...cls });
    }
    const interest = await buildTable('interest-late-fee', { companyId, fy, quarter: null, asOf });
    ok(res, { financialYear: fy, asOf, quarters, estimatedInterestAndFees: { columns: interest.columns, rows: interest.rows, notes: interest.notes } });
  } catch (e) { next(e); }
});

// ------------------------------------------------------------- reports and exports

apiRouter.get('/companies/:companyId/reports/:type', requireCompany('read'), async (req, res, next) => {
  try {
    const companyId = P(req).companyId;
    const type = P(req).type as ReportType;
    if (!(REPORT_TYPES as readonly string[]).includes(type)) throw new DomainError('Unknown report', 404);
    const format = String(req.query.format ?? 'csv');
    const company = await L.getCompany(companyId);
    const fy = qFy(req.query.fy, company.financialYear);
    const quarter = qInt(req.query.quarter) ?? null;
    const asOf = typeof req.query.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf) ? req.query.asOf : todayIst();

    if (type === 'project-backup') {
      if (!['super_admin', 'company_admin'].includes(res.locals.role)) return void res.status(403).json({ error: 'Only company admins can export a full backup' });
      const t = await buildTable(type, { companyId, fy, quarter, asOf });
      await audit({ userId: req.user!.id, companyId, action: 'backup_exported', entity: 'company', entityId: companyId });
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="barg-backup-${fy}.json"`);
      return void res.send(t.rows[0][0]);
    }
    if (type === 'fvu-output') {
      const ret = await L.getReturn(companyId, String(req.query.returnId ?? ''));
      if (!ret) throw new DomainError('Return not found', 404);
      const bin = await buildBinaryReport('fvu-output', companyId, ret.id);
      if (!bin) throw new DomainError('No successful official FVU output exists for this return', 409);
      await audit({ userId: req.user!.id, companyId, action: 'fvu_output_downloaded', entity: 'return', entityId: ret.id });
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${bin.name}"`);
      return void res.send(bin.bytes);
    }

    const table = await buildTable(type, { companyId, fy, quarter, asOf });
    const base = `${type}-${fy}${quarter ? `-Q${quarter}` : ''}`;
    await audit({ userId: req.user!.id, companyId, action: 'report_exported', entity: 'report', entityId: type, details: { format } });
    switch (format) {
      case 'csv':
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
        return void res.send(toCsv(table));
      case 'json':
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition', `attachment; filename="${base}.json"`);
        return void res.send(toJson(table));
      case 'xlsx':
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
        return void res.send(await toXlsx(table));
      case 'pdf':
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${base}.pdf"`);
        return void res.send(await toPdf(table));
      default:
        throw new DomainError('format must be csv, json, xlsx or pdf');
    }
  } catch (e) { next(e); }
});

function todayIst(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function daysBetweenIso(from: string, to: string): number {
  const a = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10));
  const b = Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10));
  return Math.round((b - a) / 86_400_000);
}
