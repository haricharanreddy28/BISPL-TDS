import { RuleSet, SectionRule } from './rules';

export interface CalcInput {
  section: string;
  natureOfPayment?: string;
  grossAmountPaise: number;
  gstPaise: number;
  gstExcluded: boolean;
  /** Amount already paid to this deductee under this section in the financial year, before this transaction. */
  cumulativePaidBeforePaise: number;
  panAvailable: boolean;
  /** Lower / nil deduction certificate (Section 197). */
  ldc?: { rateBp: number; validTo: string; maxAmountPaise: number | null; usedBeforePaise: number; deductionDate: string };
  /** Confirms the preconditions for sections such as 194Q. */
  confirmations?: string[];
  /** Explicit override with a mandatory reason; applied after computation. */
  override?: { tdsPaise: number; reason: string };
}

export interface CalcResult {
  ok: boolean;
  error?: string;
  ruleVersion: string;
  taxablePaise: number;
  rateBp: number;
  tdsPaise: number;
  surchargePaise: number;
  cessPaise: number;
  totalTaxPaise: number;
  applicable: boolean;
  basis: string;
  warnings: string[];
}

export function roundTds(paise: number, roundToRupee: boolean): number {
  if (!roundToRupee) return Math.round(paise);
  return Math.round(paise / 100) * 100;
}

/** Amount on which TDS is computed: gross less GST where GST is shown separately and excluded by the rule. */
export function taxableBase(grossPaise: number, gstPaise: number, gstExcluded: boolean): number {
  const base = gstExcluded ? grossPaise - gstPaise : grossPaise;
  return Math.max(0, base);
}

export function pickRate(rule: SectionRule, natureOfPayment: string | undefined): number | undefined {
  if (natureOfPayment && rule.rates[natureOfPayment] !== undefined) return rule.rates[natureOfPayment];
  return rule.rates.default;
}

/**
 * Pure TDS computation for one transaction. No I/O. All money in integer paise.
 * Order: threshold test -> base -> rate (LDC, nature) -> 206AA floor -> rounding -> override.
 */
export function calculateTds(input: CalcInput, rules: RuleSet): CalcResult {
  const warnings: string[] = [];
  const fail = (error: string): CalcResult => ({
    ok: false, error, ruleVersion: rules.version, taxablePaise: 0, rateBp: 0, tdsPaise: 0,
    surchargePaise: 0, cessPaise: 0, totalTaxPaise: 0, applicable: false, basis: '', warnings,
  });

  const rule = rules.sections[input.section];
  if (!rule) {
    return fail(`Section ${input.section} is not configured for FY ${rules.financialYear}; enter the rate manually with an override reason`);
  }
  if (rule.requiresConfirmation && !(input.confirmations ?? []).includes(rule.requiresConfirmation)) {
    return fail(`Section ${input.section} requires confirmation: ${rule.requiresConfirmation}`);
  }
  if (input.grossAmountPaise < 0 || input.gstPaise < 0 || input.cumulativePaidBeforePaise < 0) {
    return fail('Amounts cannot be negative');
  }
  if (input.gstPaise > input.grossAmountPaise) return fail('GST cannot exceed gross amount');

  const base = taxableBase(input.grossAmountPaise, input.gstPaise, input.gstExcluded);
  const cumBefore = input.cumulativePaidBeforePaise;
  const cumAfter = cumBefore + base;

  // Threshold test
  let applicable = false;
  let taxable = 0;
  if (rule.singleThresholdPaise > 0 && base > rule.singleThresholdPaise) applicable = true;
  if (rule.annualThresholdPaise > 0 && cumAfter > rule.annualThresholdPaise) {
    applicable = true;
    if (rule.taxOnlyExcessOverAnnual) {
      taxable = Math.min(base, cumAfter - rule.annualThresholdPaise);
    }
  }
  if (rule.singleThresholdPaise === 0 && rule.annualThresholdPaise === 0) applicable = true;
  if (!applicable) {
    return {
      ok: true, ruleVersion: rules.version, taxablePaise: 0, rateBp: 0, tdsPaise: 0, surchargePaise: 0,
      cessPaise: 0, totalTaxPaise: 0, applicable: false, warnings,
      basis: `Below threshold for ${input.section} (single ${rule.singleThresholdPaise}p, annual ${rule.annualThresholdPaise}p)`,
    };
  }
  if (!rule.taxOnlyExcessOverAnnual) taxable = base;

  // Rate
  const normalRate = pickRate(rule, input.natureOfPayment);
  if (normalRate === undefined) return fail(`No rate configured for nature "${input.natureOfPayment}" under ${input.section}`);
  let rateBp = normalRate;
  let basis = `${input.section} @ ${(normalRate / 100).toFixed(2)}%`;
  let tdsRaw: number;

  if (input.ldc && input.ldc.deductionDate <= input.ldc.validTo) {
    const ldc = input.ldc;
    if (ldc.maxAmountPaise === null) {
      rateBp = ldc.rateBp;
      basis = `${input.section} under lower/nil deduction certificate @ ${(ldc.rateBp / 100).toFixed(2)}%`;
      tdsRaw = (taxable * rateBp) / 10000;
    } else {
      const remainingLdc = Math.max(0, ldc.maxAmountPaise - ldc.usedBeforePaise);
      const ldcPortion = Math.min(taxable, remainingLdc);
      const normalPortion = taxable - ldcPortion;
      tdsRaw = (ldcPortion * ldc.rateBp) / 10000 + (normalPortion * normalRate) / 10000;
      if (normalPortion > 0) {
        warnings.push('Certificate limit exceeded: the excess is deducted at the normal rate');
        basis = `${input.section}: ${ldcPortion}p under certificate @ ${(ldc.rateBp / 100).toFixed(2)}%, excess @ ${(normalRate / 100).toFixed(2)}%`;
      } else {
        rateBp = ldc.rateBp;
        basis = `${input.section} under certificate @ ${(ldc.rateBp / 100).toFixed(2)}%`;
      }
    }
  } else {
    tdsRaw = (taxable * rateBp) / 10000;
  }

  if (!input.panAvailable) {
    if (rules.noPanRateBp > rateBp) {
      warnings.push('PAN not available: Section 206AA higher rate applied');
      basis += ` ; 206AA higher rate ${(rules.noPanRateBp / 100).toFixed(2)}% (PAN not available)`;
      tdsRaw = (taxable * rules.noPanRateBp) / 10000;
      rateBp = rules.noPanRateBp;
    }
  }

  let tdsPaise = roundTds(tdsRaw, rules.roundToRupee);

  if (input.override) {
    if (!input.override.reason || !input.override.reason.trim()) return fail('An override requires a reason');
    if (!Number.isInteger(input.override.tdsPaise) || input.override.tdsPaise < 0) return fail('Override TDS must be a non-negative whole paise amount');
    tdsPaise = input.override.tdsPaise;
    basis += ` ; manually overridden: ${input.override.reason.trim()}`;
    warnings.push('TDS manually overridden');
  }

  return {
    ok: true,
    ruleVersion: rules.version,
    taxablePaise: taxable,
    rateBp,
    tdsPaise,
    surchargePaise: 0,
    cessPaise: 0,
    totalTaxPaise: tdsPaise,
    applicable: true,
    basis,
    warnings,
  };
}
