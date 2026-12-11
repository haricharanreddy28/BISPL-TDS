/** Identifier and date validators for Indian TDS statements. Pure functions, no I/O. */

export const PAN_RE = /^[A-Z]{3}[ABCFGHLJPT][A-Z][0-9]{4}[A-Z]$/;
// TAN: 4 letters, 5 digits, 1 letter. The 4th letter is the first letter of the deductor's surname/name.
export const TAN_RE = /^[A-Z]{4}[0-9]{5}[A-Z]$/;
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const CIN_RE = /^[LU][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}$/;
export const PIN_RE = /^[1-9][0-9]{5}$/;
export const MOBILE_RE = /^[6-9][0-9]{9}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

/** Official income-tax state / UT codes used in the deductor branch and address data. */
export const STATE_CODES: Record<string, string> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh',
  '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur',
  '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '25': 'Daman and Diu', '26': 'Dadra and Nagar Haveli', '27': 'Maharashtra', '28': 'Andhra Pradesh (old)',
  '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu',
  '34': 'Puducherry', '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh',
  '38': 'Ladakh',
};

export type Result<T = string> = { ok: true; value: T } | { ok: false; error: string };

export function normalise(v: unknown): string {
  return typeof v === 'string' ? v.trim().toUpperCase() : '';
}

export function validatePan(raw: unknown): Result {
  const v = normalise(raw);
  if (!PAN_RE.test(v)) return { ok: false, error: 'Invalid PAN format (expected AAAAA9999A with a valid 4th-character holder type)' };
  return { ok: true, value: v };
}

export function validateTan(raw: unknown): Result {
  const v = normalise(raw);
  if (!TAN_RE.test(v)) return { ok: false, error: 'Invalid TAN format (expected AAAA99999A)' };
  return { ok: true, value: v };
}

export function validateGstin(raw: unknown): Result {
  const v = normalise(raw);
  if (!GSTIN_RE.test(v)) return { ok: false, error: 'Invalid GSTIN format' };
  return { ok: true, value: v };
}

/** Parses 'YYYY-MM-DD' strictly, including real calendar days. */
export function parseIsoDate(raw: unknown): Result {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { ok: false, error: 'Date must be YYYY-MM-DD' };
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return { ok: false, error: `Not a real calendar date: ${raw}` };
  }
  return { ok: true, value: raw };
}

/** Financial year label such as '2025-26'. Only consecutive years are accepted. */
export function validateFinancialYear(raw: unknown): Result {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}$/.test(raw)) return { ok: false, error: 'Financial year must look like 2025-26' };
  const start = Number(raw.slice(0, 4));
  if (Number(raw.slice(5)) !== (start + 1) % 100) return { ok: false, error: 'Financial year end must be the next year' };
  return { ok: true, value: raw };
}

/** Quarter of the financial year for a date: Q1 Apr-Jun, Q2 Jul-Sep, Q3 Oct-Dec, Q4 Jan-Mar. */
export function quarterForDate(isoDate: string): number {
  const m = Number(isoDate.slice(5, 7));
  if (m >= 4 && m <= 6) return 1;
  if (m >= 7 && m <= 9) return 2;
  if (m >= 10 && m <= 12) return 3;
  return 4;
}

/** Financial year label for a date (1 April to 31 March). */
export function financialYearForDate(isoDate: string): string {
  const y = Number(isoDate.slice(0, 4));
  const m = Number(isoDate.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

export function financialYearBounds(fy: string): { from: string; to: string } {
  const start = Number(fy.slice(0, 4));
  return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

export function validateStateCode(raw: unknown): Result {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!STATE_CODES[v]) return { ok: false, error: 'Unknown state code' };
  return { ok: true, value: v };
}
