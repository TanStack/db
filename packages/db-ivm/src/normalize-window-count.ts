/** @internal Normalize PostgreSQL counts, preserving omission and SQL NULL. */
export function normalizeWindowCount<T extends number | null | undefined>(
  value: T,
): T extends number ? number : T
export function normalizeWindowCount(
  value: number | null | undefined,
): number | null | undefined {
  if (value == null) return value
  const count = Math.round(value)
  // Negative halves round away from zero in PostgreSQL. Smaller negative
  // fractions become zero; numeric NaN/infinities and int8 overflow reject.
  if (!(value > -0.5 && count < 2 ** 63))
    throw new RangeError(`Invalid window count`)
  return count + 0
}
