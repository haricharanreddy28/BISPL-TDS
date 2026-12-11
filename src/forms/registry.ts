/**
 * Status of each TDS/TCS statement form. A form is only offered when its record layout is in a verified spec under
 * specs/<form>/. Correction returns also need the official consolidated data, which is listed as a blocker.
 */
export interface FormStatus {
  form: '24Q' | '26Q' | '27Q' | '27EQ';
  name: string;
  status: 'available' | 'spec_not_verified' | 'not_started';
  note: string;
  correctionReturns: 'blocked_official_data' | 'not_started';
}

export const FORMS: FormStatus[] = [
  { form: '26Q', name: 'Resident non-salary payments', status: 'spec_not_verified', note: 'Engine, validation, queue and packaging are in place. The official 26Q record layout and FVU invocation are not yet verified.', correctionReturns: 'blocked_official_data' },
  { form: '24Q', name: 'Salary', status: 'not_started', note: 'Not started. Needs its own official record layout and salary-specific rules.', correctionReturns: 'not_started' },
  { form: '27Q', name: 'Non-resident payments', status: 'not_started', note: 'Not started. Needs its own official record layout and treaty/remittance rules.', correctionReturns: 'not_started' },
  { form: '27EQ', name: 'TCS', status: 'not_started', note: 'Not started. Needs its own official record layout and TCS rules.', correctionReturns: 'not_started' },
];
