/** Stellar assets have 7 decimal places. */
const DECIMALS = 7;

/** Beyond this, a JSON number can no longer hold all 7 decimals exactly. */
export const MAX_AMOUNT = Number.MAX_SAFE_INTEGER / 10 ** DECIMALS;

export const roundAmount = (n: number): number =>
  Math.round((n + Number.EPSILON) * 10 ** DECIMALS) / 10 ** DECIMALS;

/** Plain decimal notation (never `1e-7`), without trailing zeros. */
export const formatAmount = (n: number): string => n.toFixed(DECIMALS).replace(/\.?0+$/, '');

/** Normalizes a spend limit to a decimal string, or returns null if it is not a positive amount. */
export function parseLimit(value: number | string): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0 || value > MAX_AMOUNT) return null;
    const text = formatAmount(value);
    return Number(text) > 0 ? text : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/^\$/, '');
  return /^\d+(\.\d{1,7})?$/.test(text) && Number(text) > 0 ? text : null;
}
