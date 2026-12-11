/**
 * Builds the render contexts for a quarterly statement from loaded return data, following the record scopes
 * declared in the verified spec, and renders the body via the spec-driven renderer.
 *
 * Context keys available to spec field sources: deductor.*, batch.*, challan.*, txn.*, deductee.*
 */
import { EtdsSpec, Ctx, renderStatement } from '../spec/etds';
import { paiseToRupees } from '../lib/money';
import type { Company } from './ledger';

export interface ReturnData {
  financialYear: string;
  quarter: number;
  company: Company;
  deductees: { id: string; name: string; pan: string | null; panAvailable: boolean; type: string; category: string | null }[];
  transactions: any[];
  challans: any[];
  allocations: { transaction_id: string; challan_id: string; amount_paise: number; bsr_code: string; serial_no: string; deposit_date: string }[];
}

export function deductorContext(data: ReturnData): Record<string, unknown> {
  const c = data.company as unknown as Record<string, unknown>;
  return {
    name: c.name, tan: c.tan, pan: c.pan, deductorCategory: c.deductorCategory, branchDivision: c.branchDivision,
    addressLine1: c.addressLine1, addressLine2: c.addressLine2, city: c.city, stateCode: c.stateCode, pinCode: c.pinCode,
    email: c.email, phone: c.phone, responsiblePersonName: c.responsiblePersonName, responsiblePersonPan: c.responsiblePersonPan,
    designation: c.designation, responsibleAddress: c.responsibleAddress, mobile: c.mobile,
    financialYear: data.financialYear, quarter: data.quarter,
  };
}

/** Maps verified-spec record scopes onto the stored data. Order matches the spec's recordOrder. */
export function buildContexts(spec: EtdsSpec, data: ReturnData): Ctx[][] {
  const deductor = deductorContext(data);
  const batch = { financialYear: data.financialYear, quarter: data.quarter, statementType: 'regular' };
  const dedById = new Map(data.deductees.map((d) => [d.id, d]));
  const challanById = new Map(data.challans.map((c) => [c.id, c]));
  return spec.records.map((rec) => {
    if (rec.scope === 'once') return [{ deductor, batch }];
    if (rec.scope === 'perChallan') return data.challans.map((c) => ({ deductor, batch, challan: { ...c, totalRupees: paiseToRupees(c.totalPaise) } }));
    return data.transactions.map((t) => {
      const ded = dedById.get(t.deducteeId);
      const linked = data.allocations.filter((a) => a.transaction_id === t.id);
      const challan = linked.length ? challanById.get(linked[0].challan_id) : undefined;
      return {
        deductor, batch,
        deductee: { name: ded?.name, pan: ded?.pan, type: ded?.type, category: ded?.category },
        txn: { ...t, grossRupees: paiseToRupees(t.grossPaise), tdsRupees: paiseToRupees(t.tdsPaise) },
        challan: challan ?? {},
      } as Ctx;
    });
  });
}

export function renderReturn(spec: EtdsSpec, data: ReturnData) {
  return renderStatement(spec, { contexts: buildContexts(spec, data) });
}
