/**
 * Builds the nested render context for a quarterly statement and renders it via the spec-driven renderer.
 *
 * Layout: one file header, one batch header, then for each challan a challan record followed by one deductee
 * record per transaction paid through that challan. A transaction must be fully paid through exactly one challan;
 * anything else is reported as an issue so that no statement is produced with an unsupported structure.
 */
import { EtdsSpec, RenderError, StatementContext, renderStatement } from '../spec/etds';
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

type Issue = { record: string; index: number; field: string; message: string };

/** "2025-26" -> { fyCode: "202526", assessmentYear: "202627" } as used in the batch header. */
export function yearCodes(fy: string): { fyCode: string; assessmentYear: string } {
  const start = Number(fy.slice(0, 4));
  const end2 = Number(fy.slice(5, 7));
  const fyCode = `${start}${String(end2).padStart(2, '0')}`;
  const aStart = start + 1;
  const aEnd2 = (end2 + 1) % 100;
  return { fyCode, assessmentYear: `${aStart}${String(aEnd2).padStart(2, '0')}` };
}

export function deductorContext(data: ReturnData): Record<string, unknown> {
  const c = data.company as unknown as Record<string, unknown>;
  return {
    name: c.name, tan: c.tan, pan: c.pan, deductorCategory: c.deductorCategory, branchDivision: c.branchDivision,
    addressLine1: c.addressLine1, addressLine2: c.addressLine2, city: c.city, stateCode: c.stateCode, pinCode: c.pinCode,
    email: c.email, phone: c.phone, responsiblePersonName: c.responsiblePersonName, responsiblePersonPan: c.responsiblePersonPan,
    designation: c.designation, responsibleAddress: c.responsibleAddress, mobile: c.mobile, gstin: c.gstin,
  };
}

export function buildContexts(data: ReturnData, fileDate: string): { contexts: StatementContext; issues: Issue[] } {
  const issues: Issue[] = [];
  const deductor = deductorContext(data);
  const codes = yearCodes(data.financialYear);
  const dedById = new Map(data.deductees.map((d) => [d.id, d]));
  const challans = [...data.challans].sort((a, b) => (a.depositDate + a.bsrCode + a.serialNo).localeCompare(b.depositDate + b.bsrCode + b.serialNo));

  // Each transaction must be paid through exactly one challan, in full.
  const allocsByTxn = new Map<string, typeof data.allocations>();
  for (const a of data.allocations) allocsByTxn.set(a.transaction_id, [...(allocsByTxn.get(a.transaction_id) ?? []), a]);
  const txnsByChallan = new Map<string, any[]>();
  for (const t of data.transactions) {
    const allocs = allocsByTxn.get(t.id) ?? [];
    if (allocs.length === 0) {
      issues.push({ record: 'DD', index: 0, field: 'challan', message: `transaction ${t.invoiceNo ?? t.id} is not paid through any challan` });
      continue;
    }
    if (new Set(allocs.map((a) => a.challan_id)).size > 1) {
      issues.push({ record: 'DD', index: 0, field: 'challan', message: `transaction ${t.invoiceNo ?? t.id} is split across challans; split payments are not supported in this layout` });
      continue;
    }
    if (t.depositedPaise !== t.totalTaxPaise) {
      issues.push({ record: 'DD', index: 0, field: 'deposited', message: `transaction ${t.invoiceNo ?? t.id} is not fully deposited` });
      continue;
    }
    const cid = allocs[0].challan_id;
    txnsByChallan.set(cid, [...(txnsByChallan.get(cid) ?? []), t]);
  }

  let seq = 0;
  const groups = challans.map((c, ci) => {
    const txns = txnsByChallan.get(c.id) ?? [];
    const sum = (f: (t: any) => number) => txns.reduce((acc, t) => acc + f(t), 0);
    const challanCtx = {
      index: ci + 1,
      deducteeCount: txns.length,
      bsrCode: c.bsrCode, serialNo: c.serialNo, depositDate: c.depositDate,
      tdsPrincipalPaise: c.tdsPrincipalPaise, surchargePaise: c.surchargePaise, cessPaise: c.cessPaise,
      interestPaise: c.interestPaise, lateFeePaise: c.lateFeePaise,
      penaltyOtherPaise: (c.penaltyPaise ?? 0) + (c.otherPaise ?? 0),
      totalPaise: c.totalPaise,
      paymentClassification: c.paymentClassification,
      depositedTotalPaise: sum((t) => t.depositedPaise),
      tdsTotalPaise: sum((t) => t.tdsPaise),
      surchargeTotalPaise: sum((t) => t.surchargePaise),
      cessTotalPaise: sum((t) => t.cessPaise),
      totalTaxTotalPaise: sum((t) => t.totalTaxPaise),
    };
    const deductees = txns.map((t) => {
      seq += 1;
      const d = dedById.get(t.deducteeId);
      return {
        deductee: {
          seqNo: seq,
          code: d?.type === 'company' ? '01' : '02',
          pan: d?.pan ?? '',
          name: d?.name ?? '',
          refNo: '',
        },
        challan: { index: ci + 1 },
        txn: t,
      };
    });
    return { ctx: { deductor, batch: { ...codes, fileDate, challanCount: challans.length, period: `Q${data.quarter}` }, challan: challanCtx }, deductees };
  });

  const batchDeposit = groups.reduce((acc, g) => acc + g.ctx.challan.totalPaise, 0);
  const batch = { ...codes, fileDate, period: `Q${data.quarter}`, challanCount: challans.length, totalDepositPaise: batchDeposit };
  const contexts: StatementContext = {
    once: { FH: { deductor, batch }, BH: { deductor, batch } },
    challans: groups.map((g) => ({ ctx: { deductor, batch, challan: g.ctx.challan }, deductees: g.deductees })),
  };
  return { contexts, issues };
}

/** Today's date in India time as YYYY-MM-DD, used for the file creation date. */
export function todayIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function renderReturn(spec: EtdsSpec, data: ReturnData, fileDate: string = todayIso()) {
  const { contexts, issues } = buildContexts(data, fileDate);
  if (issues.length) throw new RenderError(issues);
  return renderStatement(spec, { contexts });
}
