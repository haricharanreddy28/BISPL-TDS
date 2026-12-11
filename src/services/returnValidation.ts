import { pool } from '../db/pool';
import * as L from './ledger';
import { validateReturn, VIssue } from './appValidation';

/** Loads a return's data and runs the application-level checks. Shared by the API routes and the FVU pipeline. */
export async function validateForReturn(companyId: string, ret: { id: string; financial_year: string; quarter: number }) {
  const data = await L.loadReturnData(companyId, ret.financial_year, ret.quarter);
  const validation = validateReturn({
    financialYear: ret.financial_year,
    quarter: ret.quarter,
    company: {
      name: data.company.name, tan: data.company.tan, pan: data.company.pan, addressLine1: data.company.addressLine1,
      city: data.company.city, stateCode: data.company.stateCode, pinCode: data.company.pinCode, email: data.company.email,
      phone: data.company.phone, responsiblePersonName: data.company.responsiblePersonName,
      responsiblePersonPan: data.company.responsiblePersonPan, designation: data.company.designation, mobile: data.company.mobile,
      responsibleAddress: data.company.responsibleAddress,
    },
    deductees: data.deductees.map((d) => ({ id: d.id, name: d.name, panAvailable: d.panAvailable, pan: d.pan })),
    transactions: data.transactions,
    challans: data.challans,
  });
  return { data, validation };
}

export type { VIssue };

/** Per-record issue lookup, so the UI can link each issue to its company, deductee, transaction or challan. */
export function issuesByRecord(issues: VIssue[]): Record<string, VIssue[]> {
  const out: Record<string, VIssue[]> = {};
  for (const i of issues) (out[i.record] ??= []).push(i);
  return out;
}

export async function latestRunFor(returnId: string) {
  const { rows } = await pool.query('SELECT * FROM fvu_runs WHERE return_id = $1 ORDER BY started_at DESC LIMIT 1', [returnId]);
  return rows[0] ?? null;
}
