/**
 * Report builders and renderers. Every report is a table of { title, columns, rows } built with company scoping.
 * Renderers: CSV (formula-injection safe), JSON, XLSX, PDF. Money columns are rupees with two decimals.
 */
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { pool } from '../db/pool';
import { decryptField, decryptBytes } from '../lib/crypto';
import { maskPan } from './ledger';
import { financialYearBounds } from '../lib/validators';
import { classifyQuarter, lateDepositInterestPaise, lateDeductionInterestPaise, depositDueDate, lateFilingFeePaise, statementDueDate, COMPLIANCE_RULE_VERSION, COMPLIANCE_RULE_STATUS } from '../tds/compliance';
import { paiseToRupees } from '../lib/money';
import { latestRunFor, validateForReturn } from './returnValidation';
import fs from 'node:fs';

export interface Table { title: string; columns: string[]; rows: (string | number | boolean | null)[][]; notes?: string[] }
const r = (paise: number) => Number(paiseToRupees(paise));

export const REPORT_TYPES = [
  'deductee-register', 'challan-register', 'quarterly-summary', 'section-summary', 'vendor-summary', 'challan-utilization',
  'outstanding-tds', 'interest-late-fee', 'validation-errors', 'receivables', 'fvu-output', 'project-backup',
] as const;
export type ReportType = typeof REPORT_TYPES[number];

export interface ReportParams { companyId: string; fy: string; quarter: number | null; asOf: string }

export async function buildTable(type: ReportType, p: ReportParams): Promise<Table> {
  const { companyId, fy, quarter } = p;
  switch (type) {
    case 'deductee-register': {
      const { rows } = await pool.query('SELECT name, pan_enc, pan_available, deductee_type, deductee_category FROM deductees WHERE company_id=$1 ORDER BY name', [companyId]);
      return { title: 'Deductee register', columns: ['Name', 'PAN (masked)', 'PAN available', 'Type', 'Category'],
        rows: rows.map((d) => [d.name, maskPan(d.pan_enc ? decryptField(d.pan_enc) : null), d.pan_available, d.deductee_type, d.deductee_category]) };
    }
    case 'challan-register': {
      const { rows } = await pool.query(
        `SELECT c.*, COALESCE((SELECT SUM(amount_paise) FROM challan_allocations a WHERE a.challan_id=c.id),0)::bigint AS alloc
           FROM challans c WHERE c.company_id=$1 AND c.deposit_date BETWEEN $2 AND $3 ORDER BY c.deposit_date`,
        [companyId, financialYearBounds(fy).from, financialYearBounds(fy).to]);
      return { title: `Challan register ${fy}`, columns: ['BSR', 'Serial', 'Deposit date', 'CIN', 'TDS principal', 'Interest', 'Late fee', 'Total', 'Allocated', 'Unallocated'],
        rows: rows.map((c) => [c.bsr_code, c.serial_no, c.deposit_date, c.cin, r(c.tds_principal_paise), r(c.interest_paise), r(c.late_fee_paise), r(c.total_paise), r(Number(c.alloc)), r(c.total_paise - Number(c.alloc))]) };
    }
    case 'quarterly-summary': {
      const { rows } = await pool.query(
        `SELECT quarter, COUNT(*)::int AS n, SUM(gross_amount_paise)::bigint AS gross, SUM(tds_paise)::bigint AS tds, SUM(total_tax_paise)::bigint AS tot, SUM(deposited_paise)::bigint AS dep
           FROM tds_transactions WHERE company_id=$1 AND financial_year=$2 GROUP BY quarter ORDER BY quarter`, [companyId, fy]);
      return { title: `Quarterly TDS summary ${fy}`, columns: ['Quarter', 'Transactions', 'Gross payments', 'TDS deducted', 'Deposited', 'Outstanding', 'Classification'],
        rows: [1, 2, 3, 4].map((q) => {
          const x = rows.find((y) => y.quarter === q);
          const cl = classifyQuarter({ transactionCount: x?.n ?? 0, tdsPaise: Number(x?.tds ?? 0), totalTaxPaise: Number(x?.tot ?? 0), depositedPaise: Number(x?.dep ?? 0) });
          return [`Q${q}`, x?.n ?? 0, r(Number(x?.gross ?? 0)), r(Number(x?.tds ?? 0)), r(Number(x?.dep ?? 0)), r(Math.max(0, Number(x?.tot ?? 0) - Number(x?.dep ?? 0))), cl.label];
        }) };
    }
    case 'section-summary': {
      const { rows } = await pool.query(
        `SELECT section, COUNT(*)::int AS n, SUM(gross_amount_paise)::bigint AS gross, SUM(tds_paise)::bigint AS tds FROM tds_transactions t
          WHERE t.company_id=$1 AND t.financial_year=$2 AND ($3::int IS NULL OR t.quarter=$3) GROUP BY section ORDER BY section`, [companyId, fy, quarter]);
      return { title: `Section-wise summary ${fy}`, columns: ['Section', 'Transactions', 'Gross', 'TDS'], rows: rows.map((x) => [x.section, x.n, r(Number(x.gross)), r(Number(x.tds))]) };
    }
    case 'vendor-summary': {
      const { rows } = await pool.query(
        `SELECT d.name, t.section, COUNT(*)::int AS n, SUM(t.gross_amount_paise)::bigint AS gross, SUM(t.tds_paise)::bigint AS tds
           FROM tds_transactions t JOIN deductees d ON d.id=t.deductee_id
          WHERE t.company_id=$1 AND t.financial_year=$2 AND ($3::int IS NULL OR t.quarter=$3) GROUP BY d.name, t.section ORDER BY d.name, t.section`, [companyId, fy, quarter]);
      return { title: `Vendor-wise summary ${fy}`, columns: ['Deductee', 'Section', 'Transactions', 'Gross', 'TDS'], rows: rows.map((x) => [x.name, x.section, x.n, r(Number(x.gross)), r(Number(x.tds))]) };
    }
    case 'challan-utilization': {
      const { rows } = await pool.query(
        `SELECT c.bsr_code, c.serial_no, c.deposit_date, c.total_paise, COALESCE(SUM(a.amount_paise),0)::bigint AS used
           FROM challans c LEFT JOIN challan_allocations a ON a.challan_id=c.id WHERE c.company_id=$1 GROUP BY c.id ORDER BY c.deposit_date`, [companyId]);
      return { title: 'Challan utilisation', columns: ['BSR', 'Serial', 'Deposit date', 'Total', 'Utilised', 'Balance', 'Utilisation %'],
        rows: rows.map((c) => [c.bsr_code, c.serial_no, c.deposit_date, r(c.total_paise), r(Number(c.used)), r(c.total_paise - Number(c.used)), c.total_paise ? Number(((Number(c.used) / c.total_paise) * 100).toFixed(2)) : 0]) };
    }
    case 'outstanding-tds': {
      const { rows } = await pool.query(
        `SELECT t.id, d.name, t.section, t.deduction_date, t.total_tax_paise, t.deposited_paise FROM tds_transactions t JOIN deductees d ON d.id=t.deductee_id
          WHERE t.company_id=$1 AND t.financial_year=$2 AND t.total_tax_paise > t.deposited_paise ORDER BY t.deduction_date`, [companyId, fy]);
      return { title: `Outstanding TDS ${fy}`, columns: ['Deductee', 'Section', 'Deduction date', 'Tax', 'Deposited', 'Outstanding', 'Deposit due date'],
        rows: rows.map((t) => [t.name, t.section, t.deduction_date, r(t.total_tax_paise), r(t.deposited_paise), r(t.total_tax_paise - t.deposited_paise), depositDueDate(t.deduction_date)]) };
    }
    case 'interest-late-fee': {
      return interestTable(p);
    }
    case 'validation-errors': {
      const { rows: rr } = await pool.query(
        `SELECT * FROM tds_returns WHERE company_id=$1 AND financial_year=$2 AND quarter=$3 AND form='26Q' AND statement_type='regular'`,
        [companyId, fy, quarter ?? 2]);
      const ret = rr[0];
      if (!ret) return { title: 'Validation errors', columns: ['Severity', 'Code', 'Record', 'Message'], rows: [], notes: ['No return exists for this period yet. Open the return first.'] };
      const { validation } = await validateForReturn(companyId, ret);
      return { title: `Validation issues ${fy} Q${ret.quarter}`, columns: ['Severity', 'Code', 'Record', 'Message'], rows: validation.issues.map((i) => [i.severity, i.code, i.record, i.message]) };
    }
    case 'receivables': {
      const { rows } = await pool.query(
        `SELECT customer_name, customer_tan, section, receipt_date, gross_amount_paise, tds_amount_paise, certificate_no, quarter FROM tds_receivables
          WHERE company_id=$1 AND financial_year=$2 AND ($3::int IS NULL OR quarter=$3) ORDER BY receipt_date`, [companyId, fy, quarter]);
      return { title: `TDS receivable (deducted by customers) ${fy}`, columns: ['Customer', 'Customer TAN', 'Section', 'Receipt date', 'Quarter', 'Gross', 'TDS', 'Certificate'],
        rows: rows.map((x) => [x.customer_name, x.customer_tan, x.section, x.receipt_date, `Q${x.quarter}`, r(x.gross_amount_paise), r(x.tds_amount_paise), x.certificate_no]) };
    }
    case 'project-backup':
      return projectBackup(companyId);
    case 'fvu-output':
      throw new Error('fvu-output is a binary report; use buildBinaryReport');
  }
}

async function interestTable(p: ReportParams): Promise<Table> {
  const { rows: txs } = await pool.query(
    `SELECT t.id, d.name, t.section, t.payment_date, t.deduction_date, t.tds_paise, t.total_tax_paise, t.deposited_paise
       FROM tds_transactions t JOIN deductees d ON d.id=t.deductee_id
      WHERE t.company_id=$1 AND t.financial_year=$2 AND ($3::int IS NULL OR t.quarter=$3)`, [p.companyId, p.fy, p.quarter]);
  const { rows: allocs } = await pool.query(
    `SELECT a.transaction_id, a.amount_paise, c.deposit_date FROM challan_allocations a JOIN challans c ON c.id=a.challan_id
      WHERE a.transaction_id IN (SELECT id FROM tds_transactions WHERE company_id=$1 AND financial_year=$2)`, [p.companyId, p.fy]);
  const out: (string | number | null)[][] = [];
  for (const t of txs) {
    const late = t.deduction_date > t.payment_date ? lateDeductionInterestPaise({ tdsPaise: t.tds_paise, paymentDate: t.payment_date, deductionDate: t.deduction_date }) : 0;
    if (late) out.push([t.name, t.section, t.deduction_date, '201(1)', r(t.tds_paise), r(late), 'Deduction after payment']);
    for (const a of allocs.filter((x) => x.transaction_id === t.id)) {
      const interest = lateDepositInterestPaise({ amountPaise: a.amount_paise, deductionDate: t.deduction_date, depositDate: a.deposit_date });
      if (a.deposit_date > depositDueDate(t.deduction_date)) out.push([t.name, t.section, t.deduction_date, '201(1A)', r(a.amount_paise), r(interest), `Deposited ${a.deposit_date}`]);
    }
    const outstanding = t.total_tax_paise - t.deposited_paise;
    if (outstanding > 0 && p.asOf > depositDueDate(t.deduction_date)) {
      const i = lateDepositInterestPaise({ amountPaise: outstanding, deductionDate: t.deduction_date, depositDate: p.asOf });
      out.push([t.name, t.section, t.deduction_date, '201(1A)', r(outstanding), r(i), `Unpaid as of ${p.asOf}`]);
    }
  }
  // 234E, per quarter statement, when the statement is filed after its due date (filing date taken as the as-of date)
  const quarters = p.quarter ? [p.quarter] : [1, 2, 3, 4];
  for (const q of quarters) {
    const { rows } = await pool.query(`SELECT COALESCE(SUM(tds_paise),0)::bigint AS tds FROM tds_transactions WHERE company_id=$1 AND financial_year=$2 AND quarter=$3`, [p.companyId, p.fy, q]);
    const due = statementDueDate(p.fy, q);
    const fee = lateFilingFeePaise({ dueDate: due, filedOn: p.asOf, statementTdsPaise: Number(rows[0].tds) });
    if (fee.feePaise > 0) out.push(['Statement', '234E', due, `Q${q} late filing`, r(Number(rows[0].tds)), r(fee.feePaise), `${fee.days} days late (as of ${p.asOf})`]);
  }
  return { title: `Interest and late fees ${p.fy} (as of ${p.asOf})`, columns: ['Deductee / statement', 'Section', 'Base date', 'Provision', 'Base amount', 'Amount', 'Note'], rows: out,
    notes: [`Rule ${COMPLIANCE_RULE_VERSION} (${COMPLIANCE_RULE_STATUS}). Estimates for review; confirm with a qualified person.`] };
}

async function projectBackup(companyId: string): Promise<Table> {
  const tables: Record<string, unknown> = {};
  const co = await pool.query('SELECT * FROM companies WHERE id=$1', [companyId]);
  const c = co.rows[0];
  tables.company = { ...c, pan_enc: c.pan_enc ? decryptField(c.pan_enc) : null, responsible_person_pan_enc: c.responsible_person_pan_enc ? decryptField(c.responsible_person_pan_enc) : null };
  tables.deductees = (await pool.query('SELECT id,name,pan_enc,pan_available,deductee_type,deductee_category FROM deductees WHERE company_id=$1', [companyId])).rows
    .map((d) => ({ ...d, pan_enc: d.pan_enc ? decryptField(d.pan_enc) : null }));
  for (const [name, sql] of Object.entries({
    tds_transactions: 'SELECT * FROM tds_transactions WHERE company_id=$1',
    challans: 'SELECT * FROM challans WHERE company_id=$1',
    challan_allocations: 'SELECT a.* FROM challan_allocations a JOIN challans c ON c.id=a.challan_id WHERE c.company_id=$1',
    tds_returns: 'SELECT * FROM tds_returns WHERE company_id=$1',
    tds_receivables: 'SELECT * FROM tds_receivables WHERE company_id=$1',
  })) tables[name] = (await pool.query(sql, [companyId])).rows;
  const json = JSON.stringify({ exportedAt: new Date().toISOString(), format: 'barg-tds-project-backup/1', tables }, null, 2);
  return { title: 'Project backup', columns: ['content'], rows: [[json]] };
}

/** Binary report: the latest officially validated FVU output (decrypted), or null when none exists. */
export async function buildBinaryReport(type: 'fvu-output', companyId: string, returnId: string): Promise<{ name: string; bytes: Buffer } | null> {
  if (type !== 'fvu-output') throw new Error('unsupported binary report');
  const run = await latestRunFor(returnId);
  if (!run || run.status !== 'validated' || !run.output_path) return null;
  return { name: `fvu-output-${returnId}.fvu`, bytes: decryptBytes(fs.readFileSync(run.output_path, 'utf8')) };
}

// ---------------------------------------------------------------- renderers

/** Protects against spreadsheet formula injection: cells beginning with = + - @ are prefixed with an apostrophe. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(t: Table): Buffer {
  const lines = [t.columns.map(csvCell).join(','), ...t.rows.map((row) => row.map(csvCell).join(','))];
  return Buffer.from('﻿' + lines.join('\r\n') + '\r\n', 'utf8');
}

export function toJson(t: Table): Buffer {
  return Buffer.from(JSON.stringify({ title: t.title, generatedAt: new Date().toISOString(), columns: t.columns, rows: t.rows, notes: t.notes ?? [] }, null, 2), 'utf8');
}

export async function toXlsx(t: Table): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(t.title.slice(0, 31));
  ws.addRow(t.columns);
  ws.getRow(1).font = { bold: true };
  for (const row of t.rows) ws.addRow(row.map((v) => (typeof v === 'string' && /^[=+\-@]/.test(v) ? `'${v}` : v)));
  ws.columns.forEach((c) => { c.width = 22; });
  if (t.notes?.length) { ws.addRow([]); for (const n of t.notes) ws.addRow([n]); }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function toPdf(t: Table): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 32 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.fillColor('#1b2f4e').fontSize(14).text('BARG INFO SOLUTIONS PRIVATE LIMITED', { continued: false });
    doc.fontSize(11).fillColor('#000').text(t.title);
    doc.moveDown(0.5);
    const width = doc.page.width - 64;
    const colW = width / t.columns.length;
    const drawRow = (cells: unknown[], bold = false) => {
      const y = doc.y;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
      let maxH = 0;
      cells.forEach((cell, i) => {
        const text = cell === null || cell === undefined ? '' : String(cell);
        const h = doc.heightOfString(text, { width: colW - 4 });
        maxH = Math.max(maxH, h);
        doc.text(text, 32 + i * colW + 2, y, { width: colW - 4 });
      });
      doc.y = y + maxH + 4;
      if (doc.y > doc.page.height - 60) doc.addPage();
    };
    drawRow(t.columns, true);
    for (const row of t.rows) drawRow(row);
    if (t.rows.length === 0) doc.fontSize(9).text('No records.');
    for (const n of t.notes ?? []) doc.moveDown(0.3).fontSize(8).fillColor('#555').text(n);
    doc.end();
  });
}
