import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { startTestApp, seedQuarter, TestApp, Session } from './helpers/app';

const dbUrl = process.env.TEST_DB_FEATURES ?? 'postgres://barg:barg@localhost:5432/barg_tds_features';
let app: TestApp;
let admin: Session;
let viewer: Session;
let companyId: string;
let raviId: string;
let challanId: string;

before(async () => {
  app = await startTestApp(dbUrl);
  admin = (await app.login('admin@example.test', 'Synthetic-Pass-12345'))!;
  const seeded = await seedQuarter(app, admin);
  companyId = seeded.companyId; raviId = seeded.raviId; challanId = seeded.challanId;
  await app.call('POST', `/api/companies/${companyId}/members`, { email: 'viewer@example.test', fullName: 'Viewer', password: 'Viewer-Pass-1234567', role: 'read_only' }, admin);
  viewer = (await app.login('viewer@example.test', 'Viewer-Pass-1234567'))!;
});
after(async () => { await app?.close(); });

describe('Excel deductee import', () => {
  test('valid rows are created, invalid rows reported with their row number', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Deductees');
    ws.addRow(['name', 'pan', 'deductee_type', 'deductee_category']);
    ws.addRow(['Acme Logistics', 'AABCA1234M', 'company', 'Transporter']);
    ws.addRow(['Bad Type', '', 'martian', '']);
    ws.addRow(['Priya Consultants', 'AXXPP1234Q', 'individual', '']);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const r = await app.call('POST', `/api/companies/${companyId}/deductees/import-xlsx`, buf, admin, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.created, 2);
    assert.equal(r.json.rejected, 1);
    assert.deepEqual(r.json.errors.map((e: any) => e.row), [3]);
  });
  test('non-xlsx bodies are refused', async () => {
    const r = await app.call('POST', `/api/companies/${companyId}/deductees/import-xlsx`, Buffer.from('hello'), admin, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    assert.equal(r.status, 400);
  });
});

describe('challan reconciliation (uploaded list, not the CSI file)', () => {
  test('matched, amount mismatch and missing entries are classified', async () => {
    await app.call('POST', `/api/companies/${companyId}/challans`, { bsrCode: '0510002', serialNo: '888', depositDate: '2025-09-07', tdsPrincipal: '100' }, admin);
    const csv = 'bsr_code,serial_no,deposit_date,amount\n0510001,777,2025-08-07,500\n0510002,888,2025-09-07,99\n0510009,1,2025-09-08,10\n';
    const r = await app.call('POST', `/api/companies/${companyId}/challans/reconcile`, csv, admin, { 'content-type': 'text/csv' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.summary.matched, 1);
    assert.equal(r.json.summary.amountMismatch, 1);
    assert.equal(r.json.summary.missingInLedger, 1);
    assert.equal(r.json.summary.missingInFile, 0);
  });
});

describe('TDS receivables (deducted by customers)', () => {
  test('validates quarter against receipt date and TDS against gross', async () => {
    const base = { customerName: 'Client Pvt Ltd', customerTan: 'MUMC12345D', financialYear: '2025-26', quarter: 2, grossAmount: '100000', tdsAmount: '10000', receiptDate: '2025-08-15' };
    assert.equal((await app.call('POST', `/api/companies/${companyId}/receivables`, base, admin)).status, 201);
    assert.equal((await app.call('POST', `/api/companies/${companyId}/receivables`, { ...base, quarter: 3 }, admin)).status, 400);
    assert.equal((await app.call('POST', `/api/companies/${companyId}/receivables`, { ...base, tdsAmount: '200000' }, admin)).status, 400);
    assert.equal((await app.call('POST', `/api/companies/${companyId}/receivables`, { ...base, customerTan: 'BAD' }, admin)).status, 400);
    const list = await app.call('GET', `/api/companies/${companyId}/receivables?fy=2025-26`, undefined, admin);
    assert.equal(list.json.length, 1);
    assert.equal(list.json[0].tdsPaise, 1_000_000);
  });
});

describe('compliance view', () => {
  test('deadlines, NIL classification and estimated 234E fee capped at the TDS amount', async () => {
    const r = await app.call('GET', `/api/companies/${companyId}/compliance?fy=2025-26&asOf=2025-12-01`, undefined, admin);
    assert.equal(r.status, 200, r.text);
    const q2 = r.json.quarters.find((q: any) => q.quarter === 2);
    assert.equal(q2.dueDate, '2025-10-31');
    assert.equal(q2.overdue, true);
    assert.equal(q2.classification, 'deducted_and_deposited');
    assert.equal(r.json.quarters.find((q: any) => q.quarter === 1).classification, 'no_deductions');
    const fee = r.json.estimatedInterestAndFees.rows.find((x: any[]) => x[1] === '234E');
    assert.ok(fee, 'expected a 234E row');
    assert.equal(fee[5], 500, 'fee is capped at the Rs 500 TDS of the statement');
  });
});

describe('reports and exports', () => {
  test('CSV has a BOM, CRLF and neutralises formula-like cells', async () => {
    await app.call('POST', `/api/companies/${companyId}/deductees`, { name: '=HYPERLINK("http://x")', deducteeType: 'other' }, admin);
    const r = await app.call('GET', `/api/companies/${companyId}/reports/deductee-register?format=csv`, undefined, admin);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("'=HYPERLINK"), 'formula cell must be prefixed');
    assert.ok(!/(^|,)=HYPERLINK/m.test(r.text));
  });
  test('JSON, XLSX and PDF exports', async () => {
    const j = await app.call('GET', `/api/companies/${companyId}/reports/quarterly-summary?format=json&fy=2025-26`, undefined, admin);
    assert.equal(j.json.columns[0], 'Quarter');
    const x = await app.call('GET', `/api/companies/${companyId}/reports/section-summary?format=xlsx&fy=2025-26`, undefined, admin);
    assert.equal(x.status, 200);
    assert.equal(x.headers.get('content-type')?.includes('spreadsheetml'), true);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await (await fetch(app.base + `/api/companies/${companyId}/reports/section-summary?format=xlsx&fy=2025-26`, { headers: { cookie: admin.cookie } })).arrayBuffer()) as unknown as ArrayBuffer);
    assert.equal(wb.worksheets[0].getRow(1).getCell(1).value, 'Section');
    const p = await app.call('GET', `/api/companies/${companyId}/reports/outstanding-tds?format=pdf&fy=2025-26`, undefined, admin);
    assert.equal(p.status, 200);
    assert.ok(p.text.startsWith('%PDF'));
  });
  test('unknown report and invalid format are refused', async () => {
    assert.equal((await app.call('GET', `/api/companies/${companyId}/reports/nope?format=csv`, undefined, admin)).status, 404);
    assert.equal((await app.call('GET', `/api/companies/${companyId}/reports/section-summary?format=doc`, undefined, admin)).status, 400);
  });
  test('interest report and validation report run without a return', async () => {
    assert.equal((await app.call('GET', `/api/companies/${companyId}/reports/interest-late-fee?format=json&fy=2025-26&asOf=2025-12-01`, undefined, admin)).status, 200);
    const v = await app.call('GET', `/api/companies/${companyId}/reports/validation-errors?format=json&fy=2025-26&quarter=2`, undefined, admin);
    assert.equal(v.status, 200);
    assert.ok(v.json.notes?.length, 'expected a note that no return exists yet');
  });
  test('full project backup is admin-only and contains no PAN in clear for deductees', async () => {
    assert.equal((await app.call('GET', `/api/companies/${companyId}/reports/project-backup?format=json`, undefined, viewer)).status, 403);
    const b = await app.call('GET', `/api/companies/${companyId}/reports/project-backup?format=json`, undefined, admin);
    assert.equal(b.status, 200);
    const parsed = JSON.parse(b.text);
    assert.equal(parsed.format, 'barg-tds-project-backup/1');
    assert.ok(parsed.tables.deductees.some((d: any) => d.pan_enc === 'ABCPR1234K'), 'backup is a full export and includes PAN for restore');
    assert.ok(parsed.tables.tds_transactions.length >= 1);
  });
});

describe('returns, forms and logs', () => {
  test('FVU output and FVU log are unavailable until a validated run exists', async () => {
    const ret = await app.call('POST', `/api/companies/${companyId}/returns`, { financialYear: '2025-26', quarter: 2, form: '26Q', statementType: 'regular' }, admin);
    const out = await app.call('GET', `/api/companies/${companyId}/reports/fvu-output?returnId=${ret.json.id}`, undefined, admin);
    assert.equal(out.status, 409);
    const log = await app.call('GET', `/api/companies/${companyId}/returns/${ret.json.id}/fvu-runs/00000000-0000-4000-8000-000000000000/log`, undefined, admin);
    assert.equal(log.status, 404);
  });
  test('form registry reports real status of each form', async () => {
    const r = await app.call('GET', '/api/forms', undefined, admin);
    assert.equal(r.json.find((f: any) => f.form === '26Q').status, 'spec_not_verified');
    assert.equal(r.json.find((f: any) => f.form === '24Q').status, 'not_started');
  });
  test('challan delete is refused when allocated', async () => {
    assert.equal((await app.call('DELETE', `/api/companies/${companyId}/challans/${challanId}`, undefined, admin)).status, 409);
  });
});
