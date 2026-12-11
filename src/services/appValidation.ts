/**
 * Application-level validation of one quarterly return (pure, no I/O).
 * Each issue references the record it concerns so the UI can link it back to the company, deductee,
 * transaction or challan.
 */
import { findRuleSet } from '../tds/rules';
import { calculateTds } from '../tds/engine';
import { PAN_RE, TAN_RE, PIN_RE, MOBILE_RE, EMAIL_RE, STATE_CODES, financialYearBounds, quarterForDate } from '../lib/validators';

export interface VCompany {
  name?: string | null; tan?: string | null; pan?: string | null; addressLine1?: string | null; city?: string | null;
  stateCode?: string | null; pinCode?: string | null; email?: string | null; phone?: string | null;
  responsiblePersonName?: string | null; responsiblePersonPan?: string | null; designation?: string | null;
  mobile?: string | null; responsibleAddress?: string | null; deductorCategory?: string | null;
}
export interface VDeductee { id: string; name: string; panAvailable: boolean; pan: string | null }
export interface VTxn {
  id: string; deducteeId: string; section: string; natureOfPayment: string; invoiceNo: string | null; invoiceDate: string | null;
  paymentDate: string; deductionDate: string; grossPaise: number; gstPaise: number; gstExcluded: boolean;
  taxablePaise: number; rateBp: number; tdsPaise: number; surchargePaise: number; cessPaise: number; totalTaxPaise: number;
  depositedPaise: number; ldcCertificateNo: string | null; overridden: boolean; nonDeductionReason: string | null;
  cumulativeBeforePaise: number; ruleVersion: string;
}
export interface VChallan { id: string; label: string; totalPaise: number; componentsPaise: number; allocatedPaise: number; depositDate: string }

export interface VIssue { severity: 'error' | 'warning'; code: string; record: string; message: string }

export interface ValidationInput {
  financialYear: string;
  quarter: number;
  company: VCompany;
  deductees: VDeductee[];
  transactions: VTxn[];
  challans: VChallan[];
}

export function validateReturn(input: ValidationInput): { issues: VIssue[]; errorCount: number; warningCount: number; nilCandidate: boolean } {
  const issues: VIssue[] = [];
  const add = (severity: VIssue['severity'], code: string, record: string, message: string) => issues.push({ severity, code, record, message });
  const { financialYear: fy, quarter, company: c } = input;
  const bounds = financialYearBounds(fy);
  const rules = findRuleSet(fy);

  // Deductor (company) mandatory fields
  const required: [keyof VCompany, string][] = [
    ['name', 'Company name'], ['tan', 'TAN'], ['addressLine1', 'Address line 1'], ['city', 'City'],
    ['stateCode', 'State code'], ['pinCode', 'PIN code'], ['email', 'Email'], ['phone', 'Telephone'],
    ['responsiblePersonName', 'Responsible person name'], ['responsiblePersonPan', 'Responsible person PAN'],
    ['designation', 'Designation'], ['mobile', 'Mobile number'], ['responsibleAddress', 'Responsible person address'],
  ];
  for (const [key, label] of required) {
    if (!c[key]) add('error', 'DEDUCTOR_MISSING', 'company', `${label} is mandatory`);
  }
  if (c.tan && !TAN_RE.test(c.tan)) add('error', 'INVALID_TAN', 'company', 'Invalid TAN format');
  if (c.pan && !PAN_RE.test(c.pan)) add('error', 'INVALID_PAN', 'company', 'Invalid company PAN format');
  if (c.responsiblePersonPan && !PAN_RE.test(c.responsiblePersonPan)) add('error', 'INVALID_PAN', 'company', 'Invalid responsible person PAN format');
  if (c.pinCode && !PIN_RE.test(c.pinCode)) add('error', 'INVALID_PIN', 'company', 'Invalid PIN code');
  if (c.stateCode && !STATE_CODES[c.stateCode]) add('error', 'INVALID_STATE', 'company', 'Unknown state code');
  if (c.email && !EMAIL_RE.test(c.email)) add('error', 'INVALID_EMAIL', 'company', 'Invalid email address');
  if (c.mobile && !MOBILE_RE.test(c.mobile)) add('error', 'INVALID_MOBILE', 'company', 'Invalid mobile number');

  if (!rules) add('error', 'NO_RULE_SET', 'return', `No TDS rule set is configured for FY ${fy}`);
  if (quarter < 1 || quarter > 4) add('error', 'INVALID_QUARTER', 'return', 'Quarter must be 1 to 4');

  const deducteeById = new Map(input.deductees.map((d) => [d.id, d]));
  const seenInvoices = new Map<string, string>();

  for (const t of input.transactions) {
    const rec = `transaction:${t.id}`;
    const ded = deducteeById.get(t.deducteeId);
    if (!ded) add('error', 'UNKNOWN_DEDUCTEE', rec, 'Transaction refers to a deductee that does not exist');
    if (!rules?.sections[t.section]) add('error', 'INVALID_SECTION', rec, `Section ${t.section} is not configured for FY ${fy}`);
    if (t.deductionDate < bounds.from || t.deductionDate > bounds.to) add('error', 'DATE_OUTSIDE_FY', rec, `Deduction date ${t.deductionDate} is outside FY ${fy}`);
    if (t.paymentDate < bounds.from || t.paymentDate > bounds.to) add('error', 'DATE_OUTSIDE_FY', rec, `Payment date ${t.paymentDate} is outside FY ${fy}`);
    if (t.deductionDate < t.paymentDate) add('error', 'DEDUCTION_BEFORE_PAYMENT', rec, 'Deduction date cannot be earlier than the payment date');
    if (t.invoiceDate && t.invoiceDate > t.paymentDate) add('warning', 'INVOICE_AFTER_PAYMENT', rec, 'Invoice date is after the payment date');
    if (quarterForDate(t.deductionDate) !== quarter) add('error', 'WRONG_QUARTER', rec, `Deduction date ${t.deductionDate} does not fall in quarter Q${quarter}`);
    if (t.gstExcluded === false && t.gstPaise > 0) add('warning', 'GST_NOT_EXCLUDED', rec, 'GST shown but not excluded from the TDS base');
    if (t.taxablePaise > t.grossPaise) add('error', 'TAXABLE_EXCEEDS_GROSS', rec, 'Taxable amount exceeds gross amount');
    if (t.tdsPaise + t.surchargePaise + t.cessPaise !== t.totalTaxPaise) add('error', 'TAX_TOTAL_MISMATCH', rec, 'Total tax does not equal TDS + surcharge + cess');

    if (t.invoiceNo) {
      const key = `${t.deducteeId}|${t.section}|${t.invoiceNo.trim().toUpperCase()}`;
      if (seenInvoices.has(key)) add('error', 'DUPLICATE_TRANSACTION', rec, `Duplicate invoice ${t.invoiceNo} for this deductee and section`);
      seenInvoices.set(key, t.id);
    }

    if (!t.overridden && !t.ldcCertificateNo && rules?.sections[t.section]) {
      const recalc = calculateTds({
        section: t.section, natureOfPayment: t.natureOfPayment, grossAmountPaise: t.grossPaise, gstPaise: t.gstPaise,
        gstExcluded: t.gstExcluded, cumulativePaidBeforePaise: t.cumulativeBeforePaise, panAvailable: ded?.panAvailable ?? false,
      }, rules!);
      if (recalc.ok && (recalc.tdsPaise !== t.tdsPaise || recalc.rateBp !== t.rateBp)) {
        add('error', 'TDS_RECALC_MISMATCH', rec, `Stored TDS ${t.tdsPaise}p at ${t.rateBp}bp differs from recalculation ${recalc.tdsPaise}p at ${recalc.rateBp}bp`);
      }
    }

    if (t.tdsPaise > 0 && t.depositedPaise < t.totalTaxPaise) {
      add('warning', 'MISSING_CHALLAN_ALLOCATION', rec, `Tax of ${t.totalTaxPaise}p, deposited ${t.depositedPaise}p: allocate challan(s) before filing`);
    }
    if (t.depositedPaise > t.totalTaxPaise) add('error', 'OVER_ALLOCATED', rec, 'Deposited amount exceeds the tax on this transaction');
    if (t.tdsPaise === 0 && !t.nonDeductionReason) {
      add('warning', 'NIL_DEDUCTION_NO_REASON', rec, 'No TDS deducted: record the reason (threshold, lower/nil certificate, etc.)');
    }
    if (t.ldcCertificateNo && t.rateBp === 0 && t.tdsPaise === 0 && !t.nonDeductionReason) {
      add('warning', 'NIL_DEDUCTION_NO_REASON', rec, 'Nil deduction under certificate: record the certificate details');
    }
  }

  for (const ch of input.challans) {
    const rec = `challan:${ch.id}`;
    if (ch.componentsPaise !== ch.totalPaise) add('error', 'CHALLAN_TOTAL_MISMATCH', rec, `Challan ${ch.label}: components do not add to total`);
    if (ch.allocatedPaise > ch.totalPaise) add('error', 'CHALLAN_OVER_ALLOCATED', rec, `Challan ${ch.label}: allocated more than its total`);
    else if (ch.allocatedPaise < ch.totalPaise) add('warning', 'CHALLAN_UNALLOCATED_BALANCE', rec, `Challan ${ch.label}: ${ch.totalPaise - ch.allocatedPaise}p unallocated`);
  }

  const nilCandidate = input.transactions.length === 0;
  if (nilCandidate) add('warning', 'NIL_RETURN', 'return', 'No TDS transactions for this quarter: see the NIL statement guidance instead of a ZIP');

  return {
    issues,
    errorCount: issues.filter((i) => i.severity === 'error').length,
    warningCount: issues.filter((i) => i.severity === 'warning').length,
    nilCandidate,
  };
}

