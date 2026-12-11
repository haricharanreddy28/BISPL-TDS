import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { EtdsSpec, StatementContext, renderStatement, RenderError, assertVerified, SpecNotVerifiedError, loadSpec } from '../src/spec/etds';
import { validateReturn, ValidationInput } from '../src/services/appValidation';

// Harness configuration must be in the environment before the config module is first loaded.
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'barg-test-'));
const jarPath = path.join(work, 'harness-fvu.jar');
{
  const z = new AdmZip();
  z.addFile('META-INF/MANIFEST.MF', Buffer.from('Manifest-Version: 1.0\nImplementation-Version: 0.0-HARNESS\n'));
  z.writeZip(jarPath);
}
process.env.FVU_JAR_PATH = jarPath;
process.env.JAVA_BIN = path.resolve(__dirname, 'fixtures', 'fake-java-harness.sh');
process.env.FVU_TIMEOUT_MS = '2000';
process.env.DATA_DIR = path.join(work, 'data');
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');

// Harness spec: an in-memory copy used only by these tests. The real spec file is never marked verified here.
const harnessSpec = (over: Partial<EtdsSpec> = {}): EtdsSpec => ({
  form: '26Q', status: 'verified', fvuVersion: 'HARNESS', sourceDocuments: ['harness'], inputFileName: '{tan}_{fy}_{quarter}.txt',
  encoding: 'ascii', lineEnding: '\n', layout: 'delimited', delimiter: '^',
  records: [{ code: 'FH', scope: 'once', fields: [{ name: 'tan', source: 'deductor.tan', format: 'text', required: true }] }],
  fvu: {
    args: ['--mode={mode}', '--input={input}', '--outdir={outdir}'], outputExtension: '.fvu',
    successPattern: 'HARNESS-SUCCESS-MARKER', errorPattern: 'error line',
  },
  ...over,
});

describe('spec gate and renderer', () => {
  test('the shipped 26Q spec is not verified and cannot be used', () => {
    const spec = loadSpec('26Q', '9.5');
    assert.equal(spec.status, 'UNVERIFIED');
    assert.throws(() => assertVerified(spec), SpecNotVerifiedError);
  });
  test('nested rendering: once records, then challan records each followed by its deductee records', () => {
    const spec = harnessSpec({
      lineEnding: '\r\n',
      records: [
        { code: 'FH', scope: 'once', fields: [{ name: 'tan', source: 'deductor.tan', format: 'text', required: true }] },
        { code: 'CD', scope: 'perChallan', fields: [{ name: 'bsr', source: 'challan.bsrCode', format: 'text', required: true }] },
        { code: 'DD', scope: 'perDeductee', fields: [
          { name: 'line', source: '@line', format: 'integer' },
          { name: 'name', source: 'deductee.name', format: 'text', required: true },
          { name: 'tds', source: 'txn.tdsPaise', format: 'rupees_2dp', required: true },
          { name: 'date', source: 'txn.deductionDate', format: 'date_ddmmyyyy', required: true },
          { name: 'blank', format: 'text' },
        ] },
      ],
    });
    const ctx: StatementContext = {
      once: { FH: { deductor: { tan: 'HYDC16217F' } } },
      challans: [
        { ctx: { challan: { bsrCode: '0510001' } }, deductees: [
          { deductee: { name: 'A^B\nC' }, txn: { tdsPaise: 50000, deductionDate: '2025-07-10' } },
          { deductee: { name: 'Second' }, txn: { tdsPaise: 100, deductionDate: '2025-08-01' } },
        ] },
        { ctx: { challan: { bsrCode: '0510002' } }, deductees: [] },
      ],
    };
    const out = renderStatement(spec, { contexts: ctx });
    assert.equal(out.content,
      'HYDC16217F\r\n0510001\r\n3^A B C^500.00^10072025^\r\n4^Second^1.00^01082025^\r\n0510002\r\n');
    assert.deepEqual(out.counts, { FH: 1, CD: 2, DD: 2 });
  });
  test('missing mandatory field is reported with record and index', () => {
    const spec = harnessSpec();
    assert.throws(() => renderStatement(spec, { contexts: { once: { FH: { deductor: {} } }, challans: [] } }), (e: unknown) => {
      assert.ok(e instanceof RenderError);
      assert.deepEqual((e as RenderError).issues[0], { record: 'FH', index: 0, field: 'tan', message: 'tan is mandatory' });
      return true;
    });
  });
  test('whole-rupee fields reject paise, and constants are written as given', () => {
    const spec = harnessSpec({ records: [{ code: 'FH', scope: 'once', fields: [
      { name: 'code', value: 'FH', format: 'text' },
      { name: 'amt', source: 'txn.amt', format: 'paise_rupees', required: true },
    ] }] });
    assert.equal(renderStatement(spec, { contexts: { once: { FH: { txn: { amt: 42000 } } }, challans: [] } }).content, 'FH^420\n');
    assert.throws(() => renderStatement(spec, { contexts: { once: { FH: { txn: { amt: 42050 } } }, challans: [] } }), RenderError);
  });
  test('fixed-width layout pads and rejects overflow', () => {
    const spec = harnessSpec({ layout: 'fixed', records: [{ code: 'FH', scope: 'once', fields: [
      { name: 'tan', source: 'deductor.tan', format: 'text', width: 12, required: true },
      { name: 'amt', source: 'txn.amt', format: 'integer', width: 6, align: 'right', required: true },
    ] }] });
    assert.equal(renderStatement(spec, { contexts: { once: { FH: { deductor: { tan: 'HYDC16217F' }, txn: { amt: 42 } } }, challans: [] } }).content, 'HYDC16217F      42\n');
    assert.throws(() => renderStatement(spec, { contexts: { once: { FH: { deductor: { tan: 'HYDC16217FXXXX' }, txn: { amt: 42 } } }, challans: [] } }), RenderError);
  });
});

describe('official FVU adapter (harness executable, not the Protean utility)', () => {
  let fvu: typeof import('../src/services/fvu');
  before(() => { fvu = require('../src/services/fvu'); });

  test('blocked when the spec is unverified, and Java is never started', async () => {
    const r = await fvu.runFvu({ ...harnessSpec(), status: 'UNVERIFIED' }, { fileName: 'x.txt', content: Buffer.from('x') });
    assert.equal(r.status, 'blocked');
    assert.match(r.message, /UNVERIFIED/);
  });

  test('validated only when exit code is 0, marker present and one output produced', async () => {
    const r = await fvu.runFvu(harnessSpec({ fvu: { ...harnessSpec().fvu!, args: ['--mode=success', '--input={input}', '--outdir={outdir}'] } }), { fileName: 'in.txt', content: Buffer.from('HYDC16217F\n') });
    assert.equal(r.status, 'validated');
    assert.equal(r.fvuFileName, 'validated.fvu');
    assert.equal(r.fvuBytes?.toString(), 'HARNESS-OUTPUT-FOR-TESTING\n');
    assert.match(r.fvuSha256 ?? '', /^[0-9a-f]{64}$/);
    assert.equal(r.fvuVersion, '0.0-HARNESS');
  });

  test('a rejected file is reported as failed with the extracted error lines', async () => {
    const r = await fvu.runFvu(harnessSpec({ fvu: { ...harnessSpec().fvu!, args: ['--mode=reject', '--input={input}', '--outdir={outdir}'] } }), { fileName: 'in.txt', content: Buffer.from('x') });
    assert.equal(r.status, 'failed');
    assert.equal(r.exitCode, 3);
    assert.deepEqual(r.errors, ['HARNESS: error line 3: deductee PAN invalid']);
    assert.equal(r.fvuBytes, null);
  });

  test('success marker without an output file is not a validation', async () => {
    const r = await fvu.runFvu(harnessSpec({ fvu: { ...harnessSpec().fvu!, args: ['--mode=no_output', '--input={input}', '--outdir={outdir}'] } }), { fileName: 'in.txt', content: Buffer.from('x') });
    assert.equal(r.status, 'failed');
  });

  test('a hanging run is killed at the timeout and reported as an error', async () => {
    const r = await fvu.runFvu(harnessSpec({ fvu: { ...harnessSpec().fvu!, args: ['--mode=hang', '--input={input}', '--outdir={outdir}'] } }), { fileName: 'in.txt', content: Buffer.from('x') });
    assert.equal(r.status, 'error');
    assert.match(r.message, /timeout/);
  });

  test('ZIP is built only from a validated run and verifies its entry', async () => {
    const { buildFilingZip } = require('../src/services/packaging') as typeof import('../src/services/packaging');
    const run = await fvu.runFvu(harnessSpec({ fvu: { ...harnessSpec().fvu!, args: ['--mode=success', '--input={input}', '--outdir={outdir}'] } }), { fileName: 'in.txt', content: Buffer.from('x') });
    const pkg = buildFilingZip(run, 'TEST_26Q_2025-26_Q2');
    assert.equal(pkg.zipName, 'TEST_26Q_2025-26_Q2.zip');
    const entries = new AdmZip(pkg.bytes).getEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].entryName, 'validated.fvu');
    assert.equal(entries[0].getData().toString(), 'HARNESS-OUTPUT-FOR-TESTING\n');
    assert.throws(() => buildFilingZip({ ...run, status: 'failed' }, 'x'), /Refusing to package/);
  });
});

describe('application-level validation', () => {
  const company = { name: 'BARG', tan: 'HYDC16217F', addressLine1: 'a', city: 'Hyd', stateCode: '36', pinCode: '500081', email: 'a@b.co', phone: '040', responsiblePersonName: 'P', responsiblePersonPan: 'ABCPD1234E', designation: 'Director', mobile: '9876543210', responsibleAddress: 'a' };
  const txn = (over: Partial<ValidationInput['transactions'][number]> = {}) => ({
    id: 't1', deducteeId: 'd1', section: '194C', natureOfPayment: 'default', invoiceNo: 'I1', invoiceDate: '2025-07-01', paymentDate: '2025-07-10',
    deductionDate: '2025-07-10', grossPaise: 5_000_000, gstPaise: 0, gstExcluded: false, taxablePaise: 5_000_000, rateBp: 200, tdsPaise: 100_000,
    surchargePaise: 0, cessPaise: 0, totalTaxPaise: 100_000, depositedPaise: 100_000, ldcCertificateNo: null, overridden: false,
    nonDeductionReason: null, cumulativeBeforePaise: 0, ruleVersion: 'FY2025-26.v1', ...over,
  });
  const input = (t: ReturnType<typeof txn>[]): ValidationInput => ({
    financialYear: '2025-26', quarter: 2, company,
    deductees: [{ id: 'd1', name: 'Vendor', panAvailable: true, pan: 'ABCPR1234K' }], transactions: t,
    challans: [{ id: 'c1', label: 'L', totalPaise: 100_000, componentsPaise: 100_000, allocatedPaise: 100_000, depositDate: '2025-08-07' }],
  });

  test('clean quarter has no errors', () => {
    const v = validateReturn(input([txn()]));
    assert.equal(v.errorCount, 0, JSON.stringify(v.issues));
  });
  test('date outside FY, wrong quarter and deduction before payment are errors', () => {
    const v = validateReturn(input([txn({ deductionDate: '2024-05-10', paymentDate: '2024-05-10' })]));
    assert.ok(v.issues.some((i) => i.code === 'DATE_OUTSIDE_FY'));
    const w = validateReturn(input([txn({ deductionDate: '2025-10-01', paymentDate: '2025-10-01' })]));
    assert.ok(w.issues.some((i) => i.code === 'WRONG_QUARTER'));
    const d = validateReturn(input([txn({ paymentDate: '2025-07-12', deductionDate: '2025-07-10' })]));
    assert.ok(d.issues.some((i) => i.code === 'DEDUCTION_BEFORE_PAYMENT'));
  });
  test('recalculation mismatch and duplicate invoices are flagged', () => {
    const r = validateReturn(input([txn({ tdsPaise: 1, totalTaxPaise: 1, depositedPaise: 1 })]));
    assert.ok(r.issues.some((i) => i.code === 'TDS_RECALC_MISMATCH'));
    const dup = validateReturn(input([txn({ id: 'a' }), txn({ id: 'b' })]));
    assert.ok(dup.issues.some((i) => i.code === 'DUPLICATE_TRANSACTION'));
  });
  test('missing deposit is a warning; over-allocated challan is an error', () => {
    const v = validateReturn({ ...input([txn({ depositedPaise: 0 })]), challans: [{ id: 'c1', label: 'L', totalPaise: 50_000, componentsPaise: 50_000, allocatedPaise: 60_000, depositDate: '2025-08-07' }] });
    assert.ok(v.issues.some((i) => i.code === 'MISSING_CHALLAN_ALLOCATION' && i.severity === 'warning'));
    assert.ok(v.issues.some((i) => i.code === 'CHALLAN_OVER_ALLOCATED' && i.severity === 'error'));
  });
  test('no transactions means NIL guidance, not a ZIP', () => {
    const v = validateReturn(input([]));
    assert.equal(v.nilCandidate, true);
  });
  test('invalid company PAN and missing mandatory fields are errors', () => {
    const v = validateReturn({ ...input([]), company: { ...company, responsiblePersonPan: 'BAD', mobile: undefined } });
    assert.ok(v.issues.some((i) => i.code === 'INVALID_PAN'));
    assert.ok(v.issues.some((i) => i.code === 'DEDUCTOR_MISSING' && i.message.includes('Mobile')));
  });
});
