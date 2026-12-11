import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { statementDueDate, depositDueDate, monthsOrPart, lateFilingFeePaise, lateDeductionInterestPaise, lateDepositInterestPaise, classifyQuarter } from '../src/tds/compliance';

describe('due dates', () => {
  test('quarterly statement due dates for a non-government deductor', () => {
    assert.equal(statementDueDate('2025-26', 1), '2025-07-31');
    assert.equal(statementDueDate('2025-26', 2), '2025-10-31');
    assert.equal(statementDueDate('2025-26', 3), '2026-01-31');
    assert.equal(statementDueDate('2025-26', 4), '2026-05-31');
  });
  test('TDS deposit due: 7th of next month, 30 April for March', () => {
    assert.equal(depositDueDate('2025-07-10'), '2025-08-07');
    assert.equal(depositDueDate('2025-12-20'), '2026-01-07');
    assert.equal(depositDueDate('2026-03-15'), '2026-04-30');
  });
});

describe('month counting (part of a month counts as a full month)', () => {
  test('boundaries', () => {
    assert.equal(monthsOrPart('2025-01-15', '2025-02-15'), 1);
    assert.equal(monthsOrPart('2025-01-15', '2025-02-16'), 2);
    assert.equal(monthsOrPart('2025-01-15', '2025-01-20'), 1);
    assert.equal(monthsOrPart('2025-01-15', '2026-01-14'), 12);
    assert.equal(monthsOrPart('2025-01-15', '2025-01-15'), 0);
    assert.equal(monthsOrPart('2025-01-15', '2024-12-01'), 0);
  });
});

describe('late fee and interest', () => {
  test('234E: Rs 200 per day, capped at the statement TDS amount', () => {
    // due 31 Oct, filed 10 Nov -> 10 days -> Rs 2,000 (TDS Rs 50,000, not capped)
    assert.deepEqual(lateFilingFeePaise({ dueDate: '2025-10-31', filedOn: '2025-11-10', statementTdsPaise: 5_000_000 }), { feePaise: 200_000, days: 10 });
    // capped: TDS Rs 500 -> fee Rs 500
    assert.equal(lateFilingFeePaise({ dueDate: '2025-10-31', filedOn: '2025-11-30', statementTdsPaise: 50_000 }).feePaise, 50_000);
    assert.equal(lateFilingFeePaise({ dueDate: '2025-10-31', filedOn: '2025-10-31', statementTdsPaise: 50_000 }).feePaise, 0);
  });
  test('201(1A): 1.5% per month or part on late deposit', () => {
    // Rs 10,000 deducted 10 Jul, deposited 7 Sep -> 2 months -> 3% = Rs 300
    assert.equal(lateDepositInterestPaise({ amountPaise: 1_000_000, deductionDate: '2025-07-10', depositDate: '2025-09-07' }), 30_000);
  });
  test('201(1): 1% per month or part on late deduction', () => {
    assert.equal(lateDeductionInterestPaise({ tdsPaise: 100_000, paymentDate: '2025-07-10', deductionDate: '2025-08-20' }), 2_000);
  });
});

describe('quarter classification', () => {
  test('all four classes', () => {
    assert.equal(classifyQuarter({ transactionCount: 0, tdsPaise: 0, totalTaxPaise: 0, depositedPaise: 0 }).classification, 'no_deductions');
    assert.equal(classifyQuarter({ transactionCount: 2, tdsPaise: 0, totalTaxPaise: 0, depositedPaise: 0 }).classification, 'deducted_no_tds');
    assert.equal(classifyQuarter({ transactionCount: 2, tdsPaise: 500, totalTaxPaise: 500, depositedPaise: 100 }).classification, 'deducted_not_deposited');
    assert.equal(classifyQuarter({ transactionCount: 2, tdsPaise: 500, totalTaxPaise: 500, depositedPaise: 500 }).classification, 'deducted_and_deposited');
  });
});
