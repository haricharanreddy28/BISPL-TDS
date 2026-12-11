/**
 * Tests the generated 26Q v7.8 spec against the official layout, using synthetic data only.
 * These check structure and arithmetic, not acceptance by the FVU: the spec stays UNVERIFIED until FVU validation.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EtdsSpec, RenderError, renderStatement } from '../src/spec/etds';
import { buildContexts, renderReturn, yearCodes, ReturnData } from '../src/services/statement';

const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'specs', '26Q', 'fvu-9.5.json'), 'utf8')) as EtdsSpec;
const layout = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'specs', '26Q', 'source', 'layout-v7.8.json'), 'utf8'));

const company = {
  id: 'c1', name: 'Synthetic Test Company', tan: 'DELT12345A', pan: 'ABCCE9999F', entityType: 'company',
  deductorCategory: 'C', branchDivision: 'Main', addressLine1: 'Road 1', addressLine2: null, city: 'City', stateCode: '36',
  pinCode: '500001', email: 'test@example.test', phone: null, responsiblePersonName: 'Test Person', responsiblePersonPan: 'ABCPR1234K',
  designation: 'Director', responsibleAddress: 'Road 1', mobile: '9999999999', signatoryName: null, financialYear: '2025-26',
  cin: null, gstin: null,
} as never;

const deductees = [
  { id: 'd1', name: 'Company Deductee', pan: 'ABCCE1234F', panAvailable: true, type: 'company', category: null },
  { id: 'd2', name: 'Individual Deductee', pan: 'ABCPR1234K', panAvailable: true, type: 'individual', category: null },
];

// T1 and T3 are paid through challan A and B respectively; T2 through challan A.
const transactions = [
  { id: 't1', deducteeId: 'd1', section: '194C', paymentDate: '2025-07-10', deductionDate: '2025-07-10', grossPaise: 5000000,
    rateBp: 200, tdsPaise: 100000, surchargePaise: 0, cessPaise: 0, totalTaxPaise: 100000, depositedPaise: 100000, invoiceNo: 'S-1' },
  { id: 't2', deducteeId: 'd2', section: '194J', paymentDate: '2025-07-20', deductionDate: '2025-07-20', grossPaise: 2000000,
    rateBp: 1000, tdsPaise: 200000, surchargePaise: 0, cessPaise: 0, totalTaxPaise: 200000, depositedPaise: 200000, invoiceNo: 'S-2' },
  { id: 't3', deducteeId: 'd1', section: '194C', paymentDate: '2025-08-05', deductionDate: '2025-08-05', grossPaise: 1000000,
    rateBp: 200, tdsPaise: 20000, surchargePaise: 0, cessPaise: 0, totalTaxPaise: 20000, depositedPaise: 20000, invoiceNo: 'S-3' },
];

const challans = [
  { id: 'chA', bsrCode: '0510001', serialNo: '777', depositDate: '2025-08-07', totalPaise: 300000, tdsPrincipalPaise: 300000,
    surchargePaise: 0, cessPaise: 0, interestPaise: 0, lateFeePaise: 0, penaltyPaise: 0, otherPaise: 0, paymentClassification: '200' },
  { id: 'chB', bsrCode: '0510002', serialNo: '888', depositDate: '2025-09-07', totalPaise: 40000, tdsPrincipalPaise: 20000,
    surchargePaise: 0, cessPaise: 0, interestPaise: 0, lateFeePaise: 20000, penaltyPaise: 0, otherPaise: 0, paymentClassification: '200' },
];

const allocations = [
  { transaction_id: 't1', challan_id: 'chA', amount_paise: 100000, bsr_code: '0510001', serial_no: '777', deposit_date: '2025-08-07' },
  { transaction_id: 't2', challan_id: 'chA', amount_paise: 200000, bsr_code: '0510001', serial_no: '777', deposit_date: '2025-08-07' },
  { transaction_id: 't3', challan_id: 'chB', amount_paise: 20000, bsr_code: '0510002', serial_no: '888', deposit_date: '2025-09-07' },
];

const data = (over: Partial<ReturnData> = {}): ReturnData => ({
  financialYear: '2025-26', quarter: 2, company, deductees, transactions, challans, allocations, ...over,
} as ReturnData);

const FILE_DATE = '2026-12-11';
const lines = (content: string) => content.split('\r\n').filter((l) => l.length > 0).map((l) => l.split('^'));

describe('26Q v7.8 spec generated from the official layout', () => {
  test('record field counts match the official layout', () => {
    for (const rec of spec.records) {
      assert.equal(rec.fields.length, layout[rec.code].length, `${rec.code} field count`);
    }
  });

  test('batch year codes follow the financial year', () => {
    assert.deepEqual(yearCodes('2025-26'), { fyCode: '202526', assessmentYear: '202627' });
  });

  test('every line has one delimiter fewer than its fields, and records appear in nested order', () => {
    const { contexts, issues } = buildContexts(data(), FILE_DATE);
    assert.deepEqual(issues, []);
    const out = renderStatement(spec, { contexts });
    const parts = lines(out.content);
    const expectedFields: Record<string, number> = { FH: 18, BH: 72, CD: 41, DD: 54 };
    parts.forEach((p) => assert.equal(p.length, expectedFields[p[1]], `record ${p[1]} field count`));
    assert.deepEqual(parts.map((p) => p[1]), ['FH', 'BH', 'CD', 'DD', 'DD', 'CD', 'DD']);
    assert.deepEqual(parts.map((p) => p[0]), ['1', '2', '3', '4', '5', '6', '7']);
    assert.deepEqual(out.counts, { FH: 1, BH: 1, CD: 2, DD: 3 });
  });

  test('batch and challan totals agree with the deductee lines', () => {
    const { contexts } = buildContexts(data(), FILE_DATE);
    const parts = lines(renderStatement(spec, { contexts }).content);
    const bh = parts[1];
    const cdA = parts[2];
    const cdB = parts[5];
    // Batch: 2 challans, total deposit 3,400.00 rupees as whole rupees (300000 + 40000 paise).
    assert.equal(bh[3], '2');
    assert.equal(bh[46], '3400');
    // Challan A: 2 deductees, TDS 3000 rupees, total 3000 rupees, deductee TDS sum 3000.00.
    assert.equal(cdA[3], '1');
    assert.equal(cdA[4], '2');
    assert.equal(cdA[21], '3000');
    assert.equal(cdA[26], '3000');
    assert.equal(cdA[28], '3000.00');
    assert.equal(cdA[29], '3000.00');
    // Challan B: TDS 200 rupees and late filing fee 200 rupees, total 400 rupees.
    assert.equal(cdB[4], '1');
    assert.equal(cdB[26], '400');
    assert.equal(cdB[38], '200');
  });

  test('deductee line carries code, PAN, amounts, dates, rate and section in official positions', () => {
    const { contexts } = buildContexts(data(), FILE_DATE);
    const parts = lines(renderStatement(spec, { contexts }).content);
    const dd = parts[3];
    assert.equal(dd[7], '01', 'deductee code for a company');
    assert.equal(dd[9], 'ABCCE1234F', 'deductee PAN');
    assert.equal(dd[12], 'Company Deductee', 'deductee name');
    assert.equal(dd[13], '1000.00', 'income tax deducted');
    assert.equal(dd[16], '1000.00', 'total tax deducted');
    assert.equal(dd[18], '1000.00', 'total tax deposited');
    assert.equal(dd[21], '50000.00', 'amount paid');
    assert.equal(dd[22], '10072025', 'date paid');
    assert.equal(dd[25], '2.0000', 'rate');
    assert.equal(dd[32], '194C', 'section');
    assert.equal(parts[5][17], '07092025', 'challan B deposit date is in ddmmyyyy');
  });

  test('file header carries the TAN, file date and constant codes', () => {
    const { contexts } = buildContexts(data(), FILE_DATE);
    const fh = lines(renderStatement(spec, { contexts }).content)[0];
    assert.equal(fh[1], 'FH');
    assert.equal(fh[2], 'NS1');
    assert.equal(fh[3], 'R');
    assert.equal(fh[4], '11122026');
    assert.equal(fh[7], 'DELT12345A');
  });

  test('a transaction with no challan is refused rather than written without a challan', () => {
    const { issues } = buildContexts(data({ allocations: allocations.slice(1) }), FILE_DATE);
    assert.ok(issues.some((i) => /not paid through any challan/.test(i.message)));
    assert.throws(() => renderReturn(spec, data({ allocations: allocations.slice(1) }), FILE_DATE), RenderError);
  });

  test('a transaction split across two challans is refused', () => {
    const split = [...allocations, { transaction_id: 't3', challan_id: 'chA', amount_paise: 1, bsr_code: '0510001', serial_no: '777', deposit_date: '2025-08-07' }];
    const { issues } = buildContexts(data({ allocations: split }), FILE_DATE);
    assert.ok(issues.some((i) => /split across challans/.test(i.message)));
  });

  test('missing company details that the official layout makes mandatory are reported', () => {
    const bad = { ...(company as object), branchDivision: null } as never;
    assert.throws(() => renderReturn(spec, data({ company: bad }), FILE_DATE), (e: unknown) => {
      assert.ok(e instanceof RenderError);
      assert.ok((e as RenderError).issues.some((i) => i.field === 'Deductor\'s Branch/ Division' || /Branch/.test(i.field)));
      return true;
    });
  });
});
