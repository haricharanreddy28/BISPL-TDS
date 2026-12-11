/**
 * Versioned TDS rule sets, one per financial year.
 *
 * IMPORTANT: every rate and threshold below is a working value entered for development. Each rule set has
 * status "pending_official_verification" until an authorised user confirms it against the Finance Act for the
 * year and the applicable CBDT notifications, and records the source in `verifiedAgainst`. The engine
 * stamps every calculation with the rule-set version, so a changed rule never silently alters old returns.
 *
 * Amounts are in paise. Rates are in basis points (1000 = 10.00%).
 */

export interface SectionRule {
  description: string;
  /** Payment (single transaction) threshold in paise. 0 = no single-payment threshold. */
  singleThresholdPaise: number;
  /** Aggregate threshold for the financial year in paise. 0 = none. */
  annualThresholdPaise: number;
  /** Rate by nature of payment. 'default' is used when no other key matches. */
  rates: Record<string, number>;
  /** 194Q-style: tax only on the excess over the annual threshold. */
  taxOnlyExcessOverAnnual?: boolean;
  /** Preconditions the caller must confirm before the section is computed (e.g. buyer turnover above limit). */
  requiresConfirmation?: string;
}

export interface RuleSet {
  version: string;
  financialYear: string;
  status: 'pending_official_verification' | 'verified';
  verifiedAgainst: string[];
  /** Rate applied when PAN is not furnished (Section 206AA), in basis points. */
  noPanRateBp: number;
  /** Round TDS to the nearest rupee (paise must be a multiple of 100). */
  roundToRupee: boolean;
  sections: Record<string, SectionRule>;
}

export const RULE_SETS: RuleSet[] = [
  {
    version: 'FY2025-26.v1',
    financialYear: '2025-26',
    status: 'pending_official_verification',
    verifiedAgainst: [],
    noPanRateBp: 2000,
    roundToRupee: true,
    sections: {
      '194C': {
        description: 'Payments to contractors and sub-contractors',
        singleThresholdPaise: 3_000_000,
        annualThresholdPaise: 10_000_000,
        rates: { individual_huf: 100, default: 200 },
      },
      '194J': {
        description: 'Fees for professional or technical services',
        singleThresholdPaise: 0,
        annualThresholdPaise: 5_000_000,
        rates: { professional: 1000, technical: 200, default: 1000 },
      },
      '194H': {
        description: 'Commission or brokerage',
        singleThresholdPaise: 0,
        annualThresholdPaise: 2_000_000,
        rates: { default: 200 },
      },
      '194I(a)': {
        description: 'Rent of plant and machinery',
        singleThresholdPaise: 0,
        annualThresholdPaise: 6_000_000,
        rates: { default: 200 },
      },
      '194I(b)': {
        description: 'Rent of land, building or furniture',
        singleThresholdPaise: 0,
        annualThresholdPaise: 6_000_000,
        rates: { default: 1000 },
      },
      '194A': {
        description: 'Interest other than interest on securities',
        singleThresholdPaise: 0,
        annualThresholdPaise: 5_000_000,
        rates: { default: 1000 },
      },
      '194Q': {
        description: 'Purchase of goods',
        singleThresholdPaise: 0,
        annualThresholdPaise: 500_000_000,
        taxOnlyExcessOverAnnual: true,
        rates: { default: 10 },
        requiresConfirmation: 'Buyer turnover exceeded the prescribed limit in the preceding financial year',
      },
    },
  },
];

export function findRuleSet(financialYear: string): RuleSet | undefined {
  return RULE_SETS.find((r) => r.financialYear === financialYear);
}
