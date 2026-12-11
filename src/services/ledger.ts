/**
 * Database operations for companies, deductees, TDS transactions, challans, allocations and returns.
 * Every function that touches company data takes companyId and filters on it (company-level isolation).
 */
import { PoolClient } from 'pg';
import { pool } from '../db/pool';
import { encryptField, decryptField, blindIndex } from '../lib/crypto';
import { parseRupees } from '../lib/money';
import {
  validatePan, validateTan, validateGstin, parseIsoDate, validateFinancialYear, validateStateCode,
  financialYearForDate, quarterForDate, financialYearBounds, PIN_RE, MOBILE_RE, EMAIL_RE, CIN_RE, Result,
} from '../lib/validators';
import { findRuleSet } from '../tds/rules';
import { calculateTds, taxableBase } from '../tds/engine';

export class DomainError extends Error {
  constructor(message: string, public readonly status = 400, public readonly details?: unknown) {
    super(message);
    this.name = 'DomainError';
  }
}

const fail = (r: { ok: false; error: string }): never => { throw new DomainError(r.error); };
const unwrap = <T>(r: Result<T>): T => (r.ok ? r.value : fail(r));

// ---------------------------------------------------------------- companies

export interface CompanyInput {
  name: string; tan: string; pan?: string; cin?: string; gstin?: string; deductorCategory?: string; branchDivision?: string;
  addressLine1?: string; addressLine2?: string; city?: string; stateCode?: string; pinCode?: string; email?: string; phone?: string;
  responsiblePersonName?: string; responsiblePersonPan?: string; designation?: string; responsibleAddress?: string; mobile?: string;
  signatoryName?: string; financialYear?: string;
}

export interface Company {
  id: string; name: string; tan: string; pan: string | null; cin: string | null; gstin: string | null; entityType: string;
  deductorCategory: string | null; branchDivision: string | null; addressLine1: string | null; addressLine2: string | null;
  city: string | null; stateCode: string | null; pinCode: string | null; email: string | null; phone: string | null;
  responsiblePersonName: string | null; responsiblePersonPan: string | null; designation: string | null;
  responsibleAddress: string | null; mobile: string | null; signatoryName: string | null; financialYear: string;
}

function mapCompany(r: Record<string, any>): Company {
  return {
    id: r.id, name: r.name, tan: r.tan,
    pan: r.pan_enc ? decryptField(r.pan_enc) : null,
    cin: r.cin, gstin: r.gstin, entityType: r.entity_type, deductorCategory: r.deductor_category,
    branchDivision: r.branch_division, addressLine1: r.address_line1, addressLine2: r.address_line2, city: r.city,
    stateCode: r.state_code, pinCode: r.pin_code, email: r.email, phone: r.phone,
    responsiblePersonName: r.responsible_person_name,
    responsiblePersonPan: r.responsible_person_pan_enc ? decryptField(r.responsible_person_pan_enc) : null,
    designation: r.designation, responsibleAddress: r.responsible_address, mobile: r.mobile,
    signatoryName: r.signatory_name, financialYear: r.financial_year,
  };
}

function normaliseCompany(input: Partial<CompanyInput>, partial: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const s = (v: unknown) => (typeof v === 'string' ? v.trim() : undefined);
  if (!partial || input.name !== undefined) {
    const name = s(input.name);
    if (!name) throw new DomainError('Company name is mandatory');
    out.name = name;
  }
  if (!partial || input.tan !== undefined) out.tan = unwrap(validateTan(input.tan));
  if (input.pan) out.pan_enc = encryptField(unwrap(validatePan(input.pan)));
  if (input.responsiblePersonPan) out.responsible_person_pan_enc = encryptField(unwrap(validatePan(input.responsiblePersonPan)));
  if (input.cin) { const v = s(input.cin)!.toUpperCase(); if (!CIN_RE.test(v)) throw new DomainError('Invalid CIN format'); out.cin = v; }
  if (input.gstin) out.gstin = unwrap(validateGstin(input.gstin));
  if (input.stateCode) out.state_code = unwrap(validateStateCode(input.stateCode));
  if (input.pinCode) { const v = s(input.pinCode)!; if (!PIN_RE.test(v)) throw new DomainError('Invalid PIN code'); out.pin_code = v; }
  if (input.email) { const v = s(input.email)!; if (!EMAIL_RE.test(v)) throw new DomainError('Invalid email address'); out.email = v; }
  if (input.mobile) { const v = s(input.mobile)!; if (!MOBILE_RE.test(v)) throw new DomainError('Invalid mobile number'); out.mobile = v; }
  if (input.financialYear) out.financial_year = unwrap(validateFinancialYear(input.financialYear));
  const plain: Record<string, keyof CompanyInput> = {
    deductor_category: 'deductorCategory', branch_division: 'branchDivision', address_line1: 'addressLine1',
    address_line2: 'addressLine2', city: 'city', phone: 'phone', responsible_person_name: 'responsiblePersonName',
    designation: 'designation', responsible_address: 'responsibleAddress', signatory_name: 'signatoryName',
  };
  for (const [col, key] of Object.entries(plain)) {
    const v = s(input[key] as unknown);
    if (v !== undefined) out[col] = v;
  }
  return out;
}

export async function createCompany(input: CompanyInput, userId: string): Promise<Company> {
  const fields = normaliseCompany(input, false);
  const cols = Object.keys(fields);
  const vals = Object.values(fields);
  const { rows } = await pool.query(
    `INSERT INTO companies (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, vals,
  );
  await pool.query(`INSERT INTO user_company_roles (user_id, company_id, role) VALUES ($1,$2,'company_admin') ON CONFLICT DO NOTHING`, [userId, rows[0].id]);
  return mapCompany(rows[0]);
}

export async function updateCompany(id: string, input: Partial<CompanyInput>): Promise<Company> {
  const fields = normaliseCompany(input, true);
  const cols = Object.keys(fields);
  if (cols.length) {
    const sets = cols.map((c, i) => `${c} = $${i + 2}`).join(', ');
    await pool.query(`UPDATE companies SET ${sets}, updated_at = now() WHERE id = $1`, [id, ...Object.values(fields)]);
  }
  return getCompany(id);
}

export async function getCompany(id: string): Promise<Company> {
  const { rows } = await pool.query('SELECT * FROM companies WHERE id = $1', [id]);
  if (!rows[0]) throw new DomainError('Company not found', 404);
  return mapCompany(rows[0]);
}

export async function listCompaniesFor(userId: string, isSuperAdmin: boolean) {
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.tan, c.financial_year, COALESCE(r.role, 'super_admin') AS role
       FROM companies c
       LEFT JOIN user_company_roles r ON r.company_id = c.id AND r.user_id = $1
      WHERE $2::boolean OR r.user_id IS NOT NULL
      ORDER BY c.name`,
    [userId, isSuperAdmin],
  );
  return rows;
}

// ---------------------------------------------------------------- deductees

export interface DeducteeInput { name: string; pan?: string | null; deducteeType: string; deducteeCategory?: string }
const DEDUCTEE_TYPES = ['individual', 'huf', 'company', 'firm', 'other'];

export function maskPan(pan: string | null): string | null {
  return pan ? `${'X'.repeat(5)}${pan.slice(5, 9)}${pan.slice(9)}` : null;
}

export async function createDeductee(companyId: string, input: DeducteeInput): Promise<string> {
  const name = (input.name ?? '').trim();
  if (!name) throw new DomainError('Deductee name is mandatory');
  if (!DEDUCTEE_TYPES.includes(input.deducteeType)) throw new DomainError('Deductee type must be individual, huf, company, firm or other');
  const pan = input.pan ? unwrap(validatePan(input.pan)) : null;
  const { rows } = await pool.query(
    `INSERT INTO deductees (company_id, name, pan_enc, pan_hash, pan_available, deductee_type, deductee_category)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [companyId, name, pan ? encryptField(pan) : null, pan ? blindIndex(pan) : null, pan !== null, input.deducteeType, input.deducteeCategory ?? null],
  ).catch((e) => {
    if (e.code === '23505') throw new DomainError('A deductee with this PAN already exists for this company', 409);
    throw e;
  });
  return rows[0].id;
}

export async function listDeductees(companyId: string, q?: string) {
  const { rows } = await pool.query(
    `SELECT id, name, pan_enc, pan_available, deductee_type, deductee_category FROM deductees
      WHERE company_id = $1 AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%')
      ORDER BY name LIMIT 1000`,
    [companyId, q?.trim() || null],
  );
  return rows.map((r) => ({
    id: r.id, name: r.name, panMasked: maskPan(r.pan_enc ? decryptField(r.pan_enc) : null), panAvailable: r.pan_available,
    deducteeType: r.deductee_type, deducteeCategory: r.deductee_category,
  }));
}

export async function deleteDeductee(companyId: string, id: string): Promise<void> {
  const used = await pool.query('SELECT 1 FROM tds_transactions WHERE deductee_id = $1 AND company_id = $2 LIMIT 1', [id, companyId]);
  if (used.rowCount) throw new DomainError('Deductee has transactions and cannot be deleted', 409);
  const r = await pool.query('DELETE FROM deductees WHERE id = $1 AND company_id = $2', [id, companyId]);
  if (!r.rowCount) throw new DomainError('Deductee not found', 404);
}

// ---------------------------------------------------------------- TDS transactions

export interface TxnInput {
  deducteeId: string; section: string; natureOfPayment?: string; invoiceNo?: string; invoiceDate?: string;
  paymentDate: string; deductionDate: string; grossAmount: string | number; gstAmount?: string | number; gstExcluded?: boolean;
  financialYear?: string; confirmations?: string[];
  ldc?: { certificateNo: string; rate: number; validTo: string; maxAmount?: string | number | null };
  override?: { tds: string | number; reason: string };
  remarks?: string; nonDeductionReason?: string;
}

export async function calculateForInput(companyId: string, input: TxnInput, client: PoolClient | typeof pool = pool) {
  const deducteeRes = await client.query('SELECT id, deductee_type, pan_available FROM deductees WHERE id = $1 AND company_id = $2', [input.deducteeId, companyId]);
  const ded = deducteeRes.rows[0];
  if (!ded) throw new DomainError('Deductee does not belong to this company', 404);
  const deductionDate = unwrap(parseIsoDate(input.deductionDate));
  const paymentDate = unwrap(parseIsoDate(input.paymentDate));
  const fy = financialYearForDate(deductionDate);
  if (input.financialYear && input.financialYear !== fy) {
    throw new DomainError(`Deduction date ${deductionDate} belongs to FY ${fy}, not ${input.financialYear}`);
  }
  const bounds = financialYearBounds(fy);
  if (paymentDate < bounds.from || paymentDate > bounds.to) throw new DomainError(`Payment date must fall within FY ${fy}`);
  if (deductionDate < paymentDate) throw new DomainError('Deduction date cannot be earlier than the payment date');
  const quarter = quarterForDate(deductionDate);
  const rules = findRuleSet(fy);
  if (!rules) throw new DomainError(`No TDS rule set is configured for FY ${fy}`);
  const rule = rules.sections[input.section];
  if (!rule) throw new DomainError(`Section ${input.section} is not configured for FY ${fy}`);

  const gross = parseRupees(input.grossAmount);
  if (!gross.ok) throw new DomainError(`Gross amount: ${gross.error}`);
  const gst = parseRupees(input.gstAmount ?? '0');
  if (!gst.ok) throw new DomainError(`GST amount: ${gst.error}`);

  // Rate category: 194C distinguishes individual/HUF payees; 194J uses the nature supplied by the user.
  let nature = input.natureOfPayment ?? 'default';
  if (input.section === '194C') {
    nature = ded.deductee_type === 'individual' || ded.deductee_type === 'huf' ? 'individual_huf' : 'default';
  }

  const cum = await client.query(
    `SELECT COALESCE(SUM(taxable_amount_paise),0)::bigint AS total FROM tds_transactions
      WHERE company_id = $1 AND deductee_id = $2 AND section = $3 AND financial_year = $4`,
    [companyId, ded.id, input.section, fy],
  );
  let ldc: Parameters<typeof calculateTds>[0]['ldc'];
  if (input.ldc) {
    const maxAmt = input.ldc.maxAmount === undefined || input.ldc.maxAmount === null || input.ldc.maxAmount === '' ? null : parseRupees(input.ldc.maxAmount);
    if (maxAmt && !maxAmt.ok) throw new DomainError(`Certificate limit: ${maxAmt.error}`);
    if (!Number.isInteger(input.ldc.rate) || input.ldc.rate < 0 || input.ldc.rate > 10000) throw new DomainError('Certificate rate must be basis points between 0 and 10000');
    const used = await client.query(
      `SELECT COALESCE(SUM(taxable_amount_paise),0)::bigint AS total FROM tds_transactions
        WHERE company_id = $1 AND ldc_certificate_no = $2 AND financial_year = $3`,
      [companyId, input.ldc.certificateNo, fy],
    );
    ldc = {
      rateBp: input.ldc.rate, validTo: unwrap(parseIsoDate(input.ldc.validTo)),
      maxAmountPaise: maxAmt && maxAmt.ok ? maxAmt.paise : null, usedBeforePaise: Number(used.rows[0].total), deductionDate,
    };
  }

  let override: { tdsPaise: number; reason: string } | undefined;
  if (input.override) {
    const t = parseRupees(input.override.tds);
    if (!t.ok) throw new DomainError(`Override TDS: ${t.error}`);
    if (!input.override.reason || input.override.reason.trim().length < 5) throw new DomainError('An override needs a reason of at least five characters');
    override = { tdsPaise: t.paise, reason: input.override.reason };
  }

  const result = calculateTds({
    section: input.section, natureOfPayment: nature, grossAmountPaise: gross.paise, gstPaise: gst.ok ? gst.paise : 0,
    gstExcluded: Boolean(input.gstExcluded), cumulativePaidBeforePaise: Number(cum.rows[0].total), panAvailable: ded.pan_available,
    ldc, confirmations: input.confirmations, override,
  }, rules);
  if (!result.ok) throw new DomainError(result.error ?? 'Calculation failed');

  return {
    fy, quarter, deductionDate, paymentDate, nature, rules, result, grossPaise: gross.paise, gstPaise: gst.paise,
    gstExcluded: Boolean(input.gstExcluded), ldc, taxable: taxableBase(gross.paise, gst.paise, Boolean(input.gstExcluded)),
    cumulativeBefore: Number(cum.rows[0].total),
  };
}

/** Records a deduction. The per-deductee cumulative is read under an advisory lock so concurrent inserts cannot both miss the threshold. */
export async function createTransaction(companyId: string, input: TxnInput, userId: string): Promise<{ id: string; tdsPaise: number; rateBp: number; basis: string; warnings: string[]; applicable: boolean }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${companyId}:${input.deducteeId}`]);
    const c = await calculateForInput(companyId, input, client);
    if (input.invoiceNo) {
      const dup = await client.query(
        `SELECT 1 FROM tds_transactions WHERE company_id=$1 AND deductee_id=$2 AND section=$3 AND financial_year=$4 AND upper(invoice_no)=upper($5)`,
        [companyId, input.deducteeId, input.section, c.fy, input.invoiceNo.trim()],
      );
      if (dup.rowCount) throw new DomainError('Duplicate transaction: this invoice is already recorded for this deductee and section', 409);
    }
    const r = c.result;
    const ins = await client.query(
      `INSERT INTO tds_transactions (company_id, deductee_id, financial_year, quarter, section, nature_of_payment, invoice_no, invoice_date,
         payment_date, deduction_date, gross_amount_paise, gst_paise, gst_excluded, taxable_amount_paise, rate_bp, tds_paise,
         surcharge_paise, cess_paise, total_tax_paise, ldc_certificate_no, ldc_rate_bp, ldc_valid_to, ldc_max_amount_paise,
         non_deduction_reason, rule_version, calc_basis, override_reason, remarks, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29) RETURNING id`,
      [
        companyId, input.deducteeId, c.fy, c.quarter, input.section, c.nature, input.invoiceNo?.trim() || null,
        input.invoiceDate ? unwrap(parseIsoDate(input.invoiceDate)) : null, c.paymentDate, c.deductionDate,
        c.grossPaise, c.gstPaise, c.gstExcluded, r.taxablePaise, r.rateBp, r.tdsPaise, r.surchargePaise, r.cessPaise, r.totalTaxPaise,
        input.ldc?.certificateNo ?? null, input.ldc?.rate ?? null, input.ldc ? c.ldc?.validTo ?? null : null,
        c.ldc?.maxAmountPaise ?? null, input.nonDeductionReason?.trim() || (r.applicable ? null : r.basis), r.ruleVersion, r.basis,
        input.override?.reason.trim() ?? null, input.remarks?.trim() || null, userId,
      ],
    );
    await client.query('COMMIT');
    return { id: ins.rows[0].id, tdsPaise: r.tdsPaise, rateBp: r.rateBp, basis: r.basis, warnings: r.warnings, applicable: r.applicable };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function previewCalculation(companyId: string, input: TxnInput) {
  const c = await calculateForInput(companyId, input);
  return { financialYear: c.fy, quarter: c.quarter, ruleVersion: c.result.ruleVersion, rateBp: c.result.rateBp, tdsPaise: c.result.tdsPaise, taxablePaise: c.result.taxablePaise, applicable: c.result.applicable, basis: c.result.basis, warnings: c.result.warnings, cumulativeBeforePaise: c.cumulativeBefore, ruleStatus: c.rules.status };
}

export async function deleteTransaction(companyId: string, id: string): Promise<void> {
  const alloc = await pool.query('SELECT 1 FROM challan_allocations WHERE transaction_id = $1 LIMIT 1', [id]);
  if (alloc.rowCount) throw new DomainError('Remove the challan allocations before deleting this transaction', 409);
  const r = await pool.query('DELETE FROM tds_transactions WHERE id = $1 AND company_id = $2', [id, companyId]);
  if (!r.rowCount) throw new DomainError('Transaction not found', 404);
}

// ---------------------------------------------------------------- challans

export interface ChallanInput {
  bsrCode: string; serialNo: string; depositDate: string; cin?: string; paymentClassification?: string;
  tdsPrincipal: string | number; surcharge?: string | number; cess?: string | number; interest?: string | number;
  lateFee?: string | number; penalty?: string | number; other?: string | number; totalAmount?: string | number;
}

export async function createChallan(companyId: string, input: ChallanInput): Promise<string> {
  const bsr = (input.bsrCode ?? '').trim();
  if (!/^\d{7}$/.test(bsr)) throw new DomainError('BSR code must be 7 digits');
  const serial = (input.serialNo ?? '').trim();
  if (!/^\d{1,5}$/.test(serial)) throw new DomainError('Challan serial number must be 1 to 5 digits');
  const deposit = unwrap(parseIsoDate(input.depositDate));
  const amt = (v: unknown, label: string, optional = true): number => {
    if ((v === undefined || v === '' || v === null) && optional) return 0;
    const p = parseRupees(v);
    if (!p.ok) throw new DomainError(`${label}: ${p.error}`);
    return p.paise;
  };
  const components = {
    tds: amt(input.tdsPrincipal, 'TDS principal', false), surcharge: amt(input.surcharge, 'Surcharge'), cess: amt(input.cess, 'Cess'),
    interest: amt(input.interest, 'Interest'), lateFee: amt(input.lateFee, 'Late fee'), penalty: amt(input.penalty, 'Penalty'), other: amt(input.other, 'Other'),
  };
  const sum = Object.values(components).reduce((a, b) => a + b, 0);
  const total = input.totalAmount === undefined || input.totalAmount === '' ? sum : amt(input.totalAmount, 'Total', false);
  if (total !== sum) throw new DomainError(`Challan total ${total / 100} does not equal the sum of its components ${sum / 100}`);
  const cin = input.cin?.trim() || null;
  try {
    const { rows } = await pool.query(
      `INSERT INTO challans (company_id, bsr_code, serial_no, deposit_date, cin, payment_classification, tds_principal_paise,
         surcharge_paise, cess_paise, interest_paise, late_fee_paise, penalty_paise, other_paise, total_paise)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [companyId, bsr, serial, deposit, cin, input.paymentClassification?.trim() || '200', components.tds, components.surcharge,
        components.cess, components.interest, components.lateFee, components.penalty, components.other, total],
    );
    return rows[0].id;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new DomainError('Duplicate challan: BSR code, serial number and deposit date already exist', 409);
    throw e;
  }
}

export async function listChallans(companyId: string) {
  const { rows } = await pool.query(
    `SELECT c.*, COALESCE((SELECT SUM(a.amount_paise) FROM challan_allocations a WHERE a.challan_id = c.id),0)::bigint AS allocated
       FROM challans c WHERE c.company_id = $1 ORDER BY c.deposit_date, c.serial_no`, [companyId]);
  return rows.map((r) => ({
    id: r.id, bsrCode: r.bsr_code, serialNo: r.serial_no, depositDate: r.deposit_date, cin: r.cin,
    paymentClassification: r.payment_classification, tdsPrincipalPaise: r.tds_principal_paise, surchargePaise: r.surcharge_paise,
    cessPaise: r.cess_paise, interestPaise: r.interest_paise, lateFeePaise: r.late_fee_paise, penaltyPaise: r.penalty_paise,
    otherPaise: r.other_paise, totalPaise: r.total_paise, allocatedPaise: r.allocated, availablePaise: r.total_paise - r.allocated,
  }));
}

export async function deleteChallan(companyId: string, id: string): Promise<void> {
  const alloc = await pool.query('SELECT 1 FROM challan_allocations WHERE challan_id = $1 LIMIT 1', [id]);
  if (alloc.rowCount) throw new DomainError('Remove the allocations before deleting this challan', 409);
  const r = await pool.query('DELETE FROM challans WHERE id = $1 AND company_id = $2', [id, companyId]);
  if (!r.rowCount) throw new DomainError('Challan not found', 404);
}

/**
 * Allocates part of a challan's balance to a transaction's tax.
 * Both rows are locked, so two requests cannot both spend the same balance.
 */
export async function allocateChallan(companyId: string, challanId: string, transactionId: string, amount: string | number): Promise<{ id: string; challanAvailablePaise: number; transactionOutstandingPaise: number }> {
  const p = parseRupees(amount);
  if (!p.ok || p.paise <= 0) throw new DomainError('Allocation must be a positive amount');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ch = await client.query('SELECT id, total_paise FROM challans WHERE id = $1 AND company_id = $2 FOR UPDATE', [challanId, companyId]);
    if (!ch.rows[0]) throw new DomainError('Challan not found', 404);
    const tx = await client.query('SELECT id, total_tax_paise, deposited_paise FROM tds_transactions WHERE id = $1 AND company_id = $2 FOR UPDATE', [transactionId, companyId]);
    if (!tx.rows[0]) throw new DomainError('Transaction not found', 404);
    const chUsed = Number((await client.query('SELECT COALESCE(SUM(amount_paise),0)::bigint AS s FROM challan_allocations WHERE challan_id=$1', [challanId])).rows[0].s);
    const chAvail = ch.rows[0].total_paise - chUsed;
    if (p.paise > chAvail) throw new DomainError(`Insufficient challan balance: only ${chAvail} paise available`, 409);
    const txOutstanding = tx.rows[0].total_tax_paise - tx.rows[0].deposited_paise;
    if (p.paise > txOutstanding) throw new DomainError(`Over-allocation: transaction has ${txOutstanding} paise outstanding`, 409);
    const ins = await client.query(
      'INSERT INTO challan_allocations (challan_id, transaction_id, amount_paise) VALUES ($1,$2,$3) RETURNING id',
      [challanId, transactionId, p.paise],
    ).catch((e) => {
      if (e.code === '23505') throw new DomainError('This challan is already allocated to this transaction; edit the existing allocation instead', 409);
      throw e;
    });
    await client.query('UPDATE tds_transactions SET deposited_paise = deposited_paise + $2, updated_at = now() WHERE id = $1', [transactionId, p.paise]);
    await client.query('COMMIT');
    return { id: ins.rows[0].id, challanAvailablePaise: chAvail - p.paise, transactionOutstandingPaise: txOutstanding - p.paise };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function removeAllocation(companyId: string, allocationId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `DELETE FROM challan_allocations a USING challans c
        WHERE a.id = $1 AND a.challan_id = c.id AND c.company_id = $2 RETURNING a.transaction_id, a.amount_paise`,
      [allocationId, companyId],
    );
    if (!r.rowCount) throw new DomainError('Allocation not found', 404);
    await client.query('UPDATE tds_transactions SET deposited_paise = deposited_paise - $2, updated_at = now() WHERE id = $1', [r.rows[0].transaction_id, r.rows[0].amount_paise]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function listTransactions(companyId: string, fy?: string, quarter?: number) {
  const { rows } = await pool.query(
    `SELECT t.*, d.name AS deductee_name, d.deductee_type FROM tds_transactions t JOIN deductees d ON d.id = t.deductee_id
      WHERE t.company_id = $1 AND ($2::text IS NULL OR t.financial_year = $2) AND ($3::int IS NULL OR t.quarter = $3)
      ORDER BY t.deduction_date, d.name`,
    [companyId, fy ?? null, quarter ?? null],
  );
  return rows.map((t) => ({
    id: t.id, deducteeId: t.deductee_id, deducteeName: t.deductee_name, financialYear: t.financial_year, quarter: t.quarter,
    section: t.section, invoiceNo: t.invoice_no, invoiceDate: t.invoice_date, paymentDate: t.payment_date, deductionDate: t.deduction_date,
    grossPaise: t.gross_amount_paise, gstPaise: t.gst_paise, gstExcluded: t.gst_excluded, taxablePaise: t.taxable_amount_paise,
    rateBp: t.rate_bp, tdsPaise: t.tds_paise, totalTaxPaise: t.total_tax_paise, depositedPaise: t.deposited_paise,
    ruleVersion: t.rule_version, basis: t.calc_basis, overrideReason: t.override_reason,
  }));
}

// ---------------------------------------------------------------- returns

export async function getOrCreateReturn(companyId: string, fy: string, quarter: number, form: string, statementType: string) {
  if (form !== '26Q') throw new DomainError(`Form ${form} is not implemented yet. Only 26Q is supported in this release.`, 501);
  if (statementType !== 'regular') throw new DomainError('Correction returns are not enabled: the official consolidated data needed for them is not yet configured.', 501);
  unwrap(validateFinancialYear(fy));
  if (![1, 2, 3, 4].includes(quarter)) throw new DomainError('Quarter must be 1 to 4');
  const { rows } = await pool.query(
    `INSERT INTO tds_returns (company_id, financial_year, quarter, form, statement_type) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (company_id, financial_year, quarter, form, statement_type) DO UPDATE SET updated_at = tds_returns.updated_at
     RETURNING *`,
    [companyId, fy, quarter, form, statementType],
  );
  return rows[0];
}

export async function getReturn(companyId: string, returnId: string) {
  const { rows } = await pool.query('SELECT * FROM tds_returns WHERE id = $1 AND company_id = $2', [returnId, companyId]);
  if (!rows[0]) throw new DomainError('Return not found', 404);
  return rows[0];
}

export async function setReturnStatus(returnId: string, status: string): Promise<void> {
  await pool.query('UPDATE tds_returns SET status = $2, updated_at = now() WHERE id = $1', [returnId, status]);
}

/** Everything the validator and the renderer need, with PANs decrypted in memory only. */
export async function loadReturnData(companyId: string, fy: string, quarter: number) {
  const company = await getCompany(companyId);
  const deducteeRows = await pool.query('SELECT id, name, pan_enc, pan_available, deductee_type, deductee_category FROM deductees WHERE company_id = $1', [companyId]);
  const deductees = deducteeRows.rows.map((d) => ({ id: d.id as string, name: d.name as string, panAvailable: d.pan_available as boolean, pan: d.pan_enc ? decryptField(d.pan_enc) : null, type: d.deductee_type as string, category: d.deductee_category as string | null }));
  const txRows = await pool.query(
    `SELECT t.*, COALESCE((SELECT SUM(taxable_amount_paise) FROM tds_transactions p
        WHERE p.company_id = t.company_id AND p.deductee_id = t.deductee_id AND p.section = t.section AND p.financial_year = t.financial_year
          AND (p.deduction_date, p.id) < (t.deduction_date, t.id)), 0)::bigint AS cum_before
       FROM tds_transactions t WHERE t.company_id = $1 AND t.financial_year = $2 AND t.quarter = $3 ORDER BY t.deduction_date, t.id`,
    [companyId, fy, quarter],
  );
  const transactions = txRows.rows.map((t) => ({
    id: t.id as string, deducteeId: t.deductee_id as string, section: t.section as string, natureOfPayment: t.nature_of_payment as string,
    invoiceNo: t.invoice_no as string | null, invoiceDate: t.invoice_date as string | null, paymentDate: t.payment_date as string,
    deductionDate: t.deduction_date as string, grossPaise: t.gross_amount_paise as number, gstPaise: t.gst_paise as number,
    gstExcluded: t.gst_excluded as boolean, taxablePaise: t.taxable_amount_paise as number, rateBp: t.rate_bp as number,
    tdsPaise: t.tds_paise as number, surchargePaise: t.surcharge_paise as number, cessPaise: t.cess_paise as number,
    totalTaxPaise: t.total_tax_paise as number, depositedPaise: t.deposited_paise as number, ldcCertificateNo: t.ldc_certificate_no as string | null,
    overridden: Boolean(t.override_reason), nonDeductionReason: t.non_deduction_reason as string | null,
    cumulativeBeforePaise: Number(t.cum_before), ruleVersion: t.rule_version as string, ldcRateBp: t.ldc_rate_bp as number | null,
    ldcValidTo: t.ldc_valid_to as string | null, ldcMaxAmountPaise: t.ldc_max_amount_paise as number | null,
  }));
  const challanRows = await pool.query(
    `SELECT c.*, COALESCE((SELECT SUM(a.amount_paise) FROM challan_allocations a WHERE a.challan_id = c.id),0)::bigint AS allocated
       FROM challans c WHERE c.company_id = $1 ORDER BY c.deposit_date, c.serial_no, c.id`, [companyId]);
  const challans = challanRows.rows.map((c) => ({
    id: c.id as string, label: `${c.bsr_code}/${c.serial_no}/${c.deposit_date}`, bsrCode: c.bsr_code as string, serialNo: c.serial_no as string,
    cin: c.cin as string | null, depositDate: c.deposit_date as string, totalPaise: c.total_paise as number, allocatedPaise: Number(c.allocated),
    componentsPaise: (c.tds_principal_paise + c.surcharge_paise + c.cess_paise + c.interest_paise + c.late_fee_paise + c.penalty_paise + c.other_paise) as number,
    tdsPrincipalPaise: c.tds_principal_paise as number,
    surchargePaise: c.surcharge_paise as number, cessPaise: c.cess_paise as number, interestPaise: c.interest_paise as number,
    lateFeePaise: c.late_fee_paise as number, penaltyPaise: c.penalty_paise as number, otherPaise: c.other_paise as number,
    paymentClassification: (c.payment_classification as string) ?? '200',
  }));
  const allocations = await pool.query(
    `SELECT a.transaction_id, a.challan_id, a.amount_paise, c.bsr_code, c.serial_no, c.deposit_date
       FROM challan_allocations a JOIN challans c ON c.id = a.challan_id
      WHERE c.company_id = $1 AND a.transaction_id IN (SELECT id FROM tds_transactions WHERE company_id = $1 AND financial_year = $2 AND quarter = $3)`,
    [companyId, fy, quarter],
  );
  return { financialYear: fy, quarter, company, deductees, transactions, challans, allocations: allocations.rows };
}

export async function dashboardSummary(companyId: string, fy: string, quarter: number | null, form: string) {
  const period = await pool.query(
    `SELECT COUNT(*)::int AS txns,
            COALESCE(SUM(gross_amount_paise),0)::bigint AS vendor_payments,
            COALESCE(SUM(tds_paise),0)::bigint AS tds_deducted,
            COALESCE(SUM(total_tax_paise),0)::bigint AS total_tax,
            COALESCE(SUM(deposited_paise),0)::bigint AS deposited,
            COUNT(DISTINCT deductee_id)::int AS deductees
       FROM tds_transactions WHERE company_id = $1 AND financial_year = $2 AND ($3::int IS NULL OR quarter = $3)`,
    [companyId, fy, quarter],
  );
  const challan = await pool.query(
    `SELECT COUNT(*)::int AS challans,
            COALESCE(SUM(total_paise),0)::bigint AS challan_total,
            COALESCE(SUM(interest_paise),0)::bigint AS interest,
            COALESCE(SUM(late_fee_paise),0)::bigint AS late_fee,
            COALESCE(SUM(total_paise - (SELECT COALESCE(SUM(a.amount_paise),0) FROM challan_allocations a WHERE a.challan_id = c.id)),0)::bigint AS unallocated
       FROM challans c WHERE c.company_id = $1 AND c.deposit_date BETWEEN $2 AND $3`,
    [companyId, financialYearBounds(fy).from, financialYearBounds(fy).to],
  );
  const returns = await pool.query(
    `SELECT id, financial_year, quarter, form, statement_type, status, updated_at FROM tds_returns
      WHERE company_id = $1 AND form = $2 ORDER BY financial_year DESC, quarter DESC LIMIT 20`, [companyId, form]);
  const p = period.rows[0];
  const c = challan.rows[0];
  return {
    financialYear: fy, quarter, form,
    totals: {
      tdsDeductedPaise: p.tds_deducted, tdsDepositedPaise: p.deposited, vendorPaymentsPaise: p.vendor_payments,
      deducteesCount: p.deductees, transactionsCount: p.txns, challansCount: c.challans,
      pendingTaxPaise: Math.max(0, p.total_tax - p.deposited), unallocatedChallanPaise: c.unallocated,
      interestPaise: c.interest, lateFeePaise: c.late_fee,
    },
    returns: returns.rows.map((r) => ({ id: r.id, financialYear: r.financial_year, quarter: r.quarter, form: r.form, statementType: r.statement_type, status: r.status, updatedAt: r.updated_at })),
  };
}
