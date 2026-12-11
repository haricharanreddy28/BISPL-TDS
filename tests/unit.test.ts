import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { validatePan, validateTan, validateGstin, parseIsoDate, validateFinancialYear, quarterForDate, financialYearForDate, financialYearBounds } from '../src/lib/validators';
import { parseRupees, paiseToRupees, formatInr } from '../src/lib/money';
import { parseCsv } from '../src/lib/csv';
import { calculateTds, roundTds } from '../src/tds/engine';
import { RuleSet } from '../src/tds/rules';

process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
const { encryptField, decryptField, blindIndex, hashPassword, verifyPassword, sha256Hex } = require('../src/lib/crypto') as typeof import('../src/lib/crypto');

const RULES: RuleSet = {
  version: 'TEST.v1', financialYear: '2025-26', status: 'pending_official_verification', verifiedAgainst: [], noPanRateBp: 2000, roundToRupee: true,
  sections: {
    '194C': { description: 'x', singleThresholdPaise: 3_000_000, annualThresholdPaise: 10_000_000, rates: { individual_huf: 100, default: 200 } },
    '194Q': { description: 'x', singleThresholdPaise: 0, annualThresholdPaise: 500_000_000, taxOnlyExcessOverAnnual: true, rates: { default: 10 }, requiresConfirmation: 'turnover' },
    '194J': { description: 'x', singleThresholdPaise: 0, annualThresholdPaise: 5_000_000, rates: { professional: 1000, technical: 200, default: 1000 } },
  },
};
const base = { gstPaise: 0, gstExcluded: false, cumulativePaidBeforePaise: 0, panAvailable: true };

describe('identifier validators', () => {
  test('PAN accepts well-formed holder types and rejects bad shape', () => {
    assert.equal(validatePan('abcpr1234k').ok, true);
    assert.equal(validatePan('ABCDE12345').ok, false);
    assert.equal(validatePan('ABCXR1234K').ok, false, 'X is not a valid holder-type letter');
    assert.equal(validatePan('ABCPR123K').ok, false);
  });
  test('TAN format', () => {
    assert.equal(validateTan('HYDC16217F').ok, true);
    assert.equal(validateTan('HYDC1621F').ok, false);
  });
  test('GSTIN format', () => {
    assert.equal(validateGstin('36AABCA1234M1Z5').ok, true);
    assert.equal(validateGstin('36AABCA1234M1A5').ok, false);
  });
  test('dates must be real calendar days', () => {
    assert.equal(parseIsoDate('2025-02-28').ok, true);
    assert.equal(parseIsoDate('2025-02-29').ok, false);
    assert.equal(parseIsoDate('25-07-01').ok, false);
  });
  test('financial year must be consecutive', () => {
    assert.equal(validateFinancialYear('2025-26').ok, true);
    assert.equal(validateFinancialYear('2025-27').ok, false);
  });
});

describe('financial calendar', () => {
  test('quarters and financial years', () => {
    assert.equal(quarterForDate('2025-04-01'), 1);
    assert.equal(quarterForDate('2025-07-01'), 2);
    assert.equal(quarterForDate('2025-12-31'), 3);
    assert.equal(quarterForDate('2026-03-31'), 4);
    assert.equal(financialYearForDate('2025-03-31'), '2024-25');
    assert.equal(financialYearForDate('2025-04-01'), '2025-26');
    assert.deepEqual(financialYearBounds('2025-26'), { from: '2025-04-01', to: '2026-03-31' });
  });
});

describe('money', () => {
  test('exact parsing without float error', () => {
    assert.deepEqual(parseRupees('0.10'), { ok: true, paise: 10 });
    assert.deepEqual(parseRupees('1234.5'), { ok: true, paise: 123450 });
    assert.equal(parseRupees('1.234').ok, false);
    assert.equal(parseRupees('-5').ok, false);
    assert.equal(parseRupees(0.1 + 0.2).ok, true); // rounds to 0.30 via toFixed
    assert.deepEqual(parseRupees(0.1 + 0.2), { ok: true, paise: 30 });
  });
  test('display helpers', () => {
    assert.equal(paiseToRupees(2650000), '26500.00');
    assert.equal(formatInr(123456789), '₹12,34,567.89');
  });
});

describe('csv', () => {
  test('quoted commas, escaped quotes and CRLF', () => {
    const rows = parseCsv('name,pan\r\n"Doe, J ""JD""",ABCPR1234K\r\n');
    assert.deepEqual(rows, [['name', 'pan'], ['Doe, J "JD"', 'ABCPR1234K']]);
  });
  test('unterminated quote is an error', () => {
    assert.throws(() => parseCsv('a,"b\n'));
  });
});

describe('TDS engine', () => {
  test('below single and annual thresholds -> not applicable', () => {
    const r = calculateTds({ ...base, section: '194C', grossAmountPaise: 2_000_000, natureOfPayment: 'default' }, RULES);
    assert.equal(r.ok, true); assert.equal(r.applicable, false); assert.equal(r.tdsPaise, 0);
  });
  test('single payment above threshold applies to full amount at individual rate', () => {
    const r = calculateTds({ ...base, section: '194C', grossAmountPaise: 5_000_000, natureOfPayment: 'individual_huf' }, RULES);
    assert.equal(r.tdsPaise, 50_000); assert.equal(r.rateBp, 100);
  });
  test('annual aggregate crossing applies to the current payment', () => {
    const r = calculateTds({ ...base, section: '194C', grossAmountPaise: 2_000_000, cumulativePaidBeforePaise: 9_000_000, natureOfPayment: 'default' }, RULES);
    assert.equal(r.applicable, true); assert.equal(r.tdsPaise, 40_000);
  });
  test('206AA: no PAN raises the rate to 20%', () => {
    const r = calculateTds({ ...base, panAvailable: false, section: '194C', grossAmountPaise: 10_000_000, natureOfPayment: 'default' }, RULES);
    assert.equal(r.rateBp, 2000); assert.equal(r.tdsPaise, 2_000_000);
    assert.ok(r.warnings.some((w) => w.includes('206AA')));
  });
  test('GST excluded from the base when flagged', () => {
    const r = calculateTds({ ...base, section: '194J', natureOfPayment: 'professional', grossAmountPaise: 7_080_000, gstPaise: 1_080_000, gstExcluded: true }, RULES);
    assert.equal(r.taxablePaise, 6_000_000); assert.equal(r.tdsPaise, 600_000);
  });
  test('technical services rate differs from professional', () => {
    const r = calculateTds({ ...base, section: '194J', natureOfPayment: 'technical', grossAmountPaise: 6_000_000 }, RULES);
    assert.equal(r.rateBp, 200); assert.equal(r.tdsPaise, 120_000);
  });
  test('lower-deduction certificate rate used while valid', () => {
    const r = calculateTds({ ...base, section: '194J', natureOfPayment: 'professional', grossAmountPaise: 6_000_000,
      ldc: { rateBp: 50, validTo: '2026-03-31', maxAmountPaise: null, usedBeforePaise: 0, deductionDate: '2025-10-01' } }, RULES);
    assert.equal(r.rateBp, 50); assert.equal(r.tdsPaise, 30_000);
  });
  test('expired certificate is ignored', () => {
    const r = calculateTds({ ...base, section: '194J', natureOfPayment: 'professional', grossAmountPaise: 6_000_000,
      ldc: { rateBp: 50, validTo: '2025-06-30', maxAmountPaise: null, usedBeforePaise: 0, deductionDate: '2025-10-01' } }, RULES);
    assert.equal(r.rateBp, 1000);
  });
  test('certificate limit: excess is taxed at normal rate with a warning', () => {
    const r = calculateTds({ ...base, section: '194J', natureOfPayment: 'professional', grossAmountPaise: 6_000_000,
      ldc: { rateBp: 0, validTo: '2026-03-31', maxAmountPaise: 2_000_000, usedBeforePaise: 0, deductionDate: '2025-10-01' } }, RULES);
    // 20,000 rupees at 0% (certificate) + 40,000 rupees at 10% (normal) = 4,000 rupees
    assert.equal(r.tdsPaise, 400_000);
    assert.ok(r.warnings.some((w) => w.includes('limit exceeded')));
  });
  test('194Q taxes only the excess over the annual threshold', () => {
    // Rs 49.5 lakh paid before, Rs 1.5 lakh now: Rs 1 lakh lies above the Rs 50 lakh threshold
    const r = calculateTds({ ...base, section: '194Q', grossAmountPaise: 15_000_000, cumulativePaidBeforePaise: 495_000_000, confirmations: ['turnover'] }, RULES);
    assert.equal(r.taxablePaise, 10_000_000); assert.equal(r.tdsPaise, 10_000);
  });
  test('194Q requires the precondition to be confirmed', () => {
    const r = calculateTds({ ...base, section: '194Q', grossAmountPaise: 60_000_000, cumulativePaidBeforePaise: 480_000_000 }, RULES);
    assert.equal(r.ok, false);
  });
  test('unconfigured section fails and asks for an override', () => {
    const r = calculateTds({ ...base, section: '194O', grossAmountPaise: 100 }, RULES);
    assert.equal(r.ok, false); assert.match(r.error ?? '', /not configured/);
  });
  test('override needs a reason and whole paise', () => {
    assert.equal(calculateTds({ ...base, section: '194C', grossAmountPaise: 5_000_000, natureOfPayment: 'default', override: { tdsPaise: 1000, reason: '' } }, RULES).ok, false);
    const r = calculateTds({ ...base, section: '194C', grossAmountPaise: 5_000_000, natureOfPayment: 'default', override: { tdsPaise: 1234, reason: 'Agreed lower amount per contract' } }, RULES);
    assert.equal(r.tdsPaise, 1234); assert.ok(r.warnings.includes('TDS manually overridden'));
  });
  test('rounding to nearest rupee', () => {
    assert.equal(roundTds(1249, true), 1200); // Rs 12.49 -> Rs 12
    assert.equal(roundTds(1250, true), 1300); // Rs 12.50 -> Rs 13
    assert.equal(roundTds(1249, false), 1249);
  });
});

describe('crypto', () => {
  test('AES-GCM round trip and tamper detection', () => {
    const c = encryptField('ABCPR1234K');
    assert.equal(decryptField(c), 'ABCPR1234K');
    const parts = c.split(':');
    parts[3] = Buffer.from('tampered-bytes-here').toString('base64');
    assert.throws(() => decryptField(parts.join(':')));
  });
  test('blind index is deterministic and case-insensitive', () => {
    assert.equal(blindIndex('abcpr1234k'), blindIndex('ABCPR1234K'));
    assert.notEqual(blindIndex('ABCPR1234K'), blindIndex('ABCPR1234L'));
  });
  test('scrypt password hashing', () => {
    const h = hashPassword('Correct-Horse-Battery-9');
    assert.equal(verifyPassword('Correct-Horse-Battery-9', h), true);
    assert.equal(verifyPassword('wrong', h), false);
    assert.equal(sha256Hex('a').length, 64);
  });
});

describe('import template', () => {
  test('example PAN in the deductee template passes validation', () => {
    assert.equal(validatePan('ABCCE1234F').ok, true);
  });
});
