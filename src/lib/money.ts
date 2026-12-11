/** Exact rupee <-> paise conversion. Input must be a string with at most two decimals (no float arithmetic). */
const RUPEES_RE = /^\d{1,13}(\.\d{1,2})?$/;

export function parseRupees(input: unknown): { ok: true; paise: number } | { ok: false; error: string } {
  const s = typeof input === 'number' ? (Number.isFinite(input) ? input.toFixed(2) : '') : typeof input === 'string' ? input.trim() : '';
  if (!RUPEES_RE.test(s)) return { ok: false, error: 'Amount must be a non-negative number with at most two decimals' };
  const [whole, frac = ''] = s.split('.');
  return { ok: true, paise: Number(whole) * 100 + Number(frac.padEnd(2, '0')) };
}

export function paiseToRupees(paise: number): string {
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${frac}`;
}

/** Indian digit grouping for display: 1,23,45,678.90 */
export function formatInr(paise: number): string {
  const [whole, frac] = paiseToRupees(Math.abs(paise)).split('.');
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + last3 : last3;
  return `${paise < 0 ? '-' : ''}₹${grouped}.${frac}`;
}
