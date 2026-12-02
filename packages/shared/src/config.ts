/**
 * Small isomorphic helpers for operator-supplied configuration. Keeping the
 * parsing semantics here gives the Worker one tested parser instead of every
 * caller open-coding `Number(...)` comparisons. The Node setup scripts mirror
 * these semantics because they validate wrangler.jsonc before a TypeScript
 * package build exists.
 */

/**
 * Parse a positive integer encoded as decimal digits. Surrounding whitespace
 * and leading zeroes are accepted; missing values, non-decimal input, zero,
 * fractional/exponent notation, and numbers outside the safe-integer range all
 * return null so callers can fail fast instead of accidentally disabling a
 * comparison with NaN or Infinity.
 */
export function parsePositiveInteger(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}
