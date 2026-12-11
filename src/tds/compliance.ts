/**
 * Statutory deadlines, late-filing fee (Section 234E) and interest (Sections 201(1) and 201(1A)), plus NIL
 * classification of a quarter. Pure functions. Money in paise. Every rule is marked as pending official verification.
 */
import { roundTds } from './engine';

export const COMPLIANCE_RULE_VERSION = 'COMPLIANCE.v1';
export const COMPLIANCE_RULE_STATUS = 'pending_official_verification';

/** Statutory due date of the quarterly TDS statement for a non-government deductor (Form 24Q/26Q/27Q). */
export function statementDueDate(fy: string, quarter: number): string {
  const start = Number(fy.slice(0, 4));
  switch (quarter) {
    case 1: return `${start}-07-31`;
    case 2: return `${start}-10-31`;
    case 3: return `${start + 1}-01-31`;
    case 4: return `${start + 1}-05-31`;
    default: throw new Error('quarter must be 1-4');
  }
}

/** Due date for depositing TDS deducted in a given month: 7th of the next month, 30 April for March deductions. */
export function depositDueDate(deductionDate: string): string {
  const y = Number(deductionDate.slice(0, 4));
  const m = Number(deductionDate.slice(5, 7));
  if (m === 3) return `${y}-04-30`;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, '0')}-07`;
}

/** Number of months or part of a month between two dates (a part of a month counts as a full month). */
export function monthsOrPart(from: string, to: string): number {
  if (to <= from) return 0;
  const [y1, m1, d1] = from.split('-').map(Number);
  const [y2, m2, d2] = to.split('-').map(Number);
  let months = (y2 * 12 + m2) - (y1 * 12 + m1);
  if (d2 > d1) months += 1;
  return Math.max(1, months);
}

function daysBetween(from: string, to: string): number {
  const a = Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)));
  const b = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)));
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

/** Section 234E: Rs 200 per day of delay in filing, capped at the TDS amount of the statement. */
export function lateFilingFeePaise(params: { dueDate: string; filedOn: string; statementTdsPaise: number }): { feePaise: number; days: number } {
  const days = daysBetween(params.dueDate, params.filedOn);
  if (params.filedOn <= params.dueDate) return { feePaise: 0, days: 0 };
  const raw = days * 20_000; // Rs 200 per day in paise
  return { feePaise: Math.min(raw, params.statementTdsPaise), days };
}

/** Section 201(1): 1% per month or part on tax not deducted when due, measured from the payment date to the deduction date. */
export function lateDeductionInterestPaise(params: { tdsPaise: number; paymentDate: string; deductionDate: string }): number {
  const months = monthsOrPart(params.paymentDate, params.deductionDate);
  return roundTds((params.tdsPaise * 100 * months) / 10000, true);
}

/** Section 201(1A): 1.5% per month or part on tax deducted but not deposited, from the deduction date to the deposit date. */
export function lateDepositInterestPaise(params: { amountPaise: number; deductionDate: string; depositDate: string }): number {
  const months = monthsOrPart(params.deductionDate, params.depositDate);
  return roundTds((params.amountPaise * 150 * months) / 10000, true);
}

export type QuarterClass = 'no_deductions' | 'deducted_no_tds' | 'deducted_not_deposited' | 'deducted_and_deposited';

/** Classifies a quarter for the NIL / guidance flow. */
export function classifyQuarter(p: { transactionCount: number; tdsPaise: number; totalTaxPaise: number; depositedPaise: number }): { classification: QuarterClass; label: string; nextStep: string } {
  if (p.transactionCount === 0) {
    return { classification: 'no_deductions', label: 'No TDS deductions in this quarter', nextStep: 'File a NIL statement declaration through TRACES. No ZIP is generated.' };
  }
  if (p.tdsPaise === 0) {
    return { classification: 'deducted_no_tds', label: 'Transactions recorded but no TDS deducted (thresholds, certificates or non-deduction)', nextStep: 'Record the non-deduction reasons. A statement is only needed if any TDS was deducted.' };
  }
  if (p.depositedPaise < p.totalTaxPaise) {
    return { classification: 'deducted_not_deposited', label: 'TDS deducted but not fully deposited', nextStep: 'Allocate challans to the outstanding tax before generating the statement.' };
  }
  return { classification: 'deducted_and_deposited', label: 'TDS deducted and deposited', nextStep: 'Run application and official validation, then generate the filing ZIP.' };
}
