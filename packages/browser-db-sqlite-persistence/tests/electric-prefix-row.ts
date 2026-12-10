import type { SourceRow } from './electric-convergence-oracle'

/** The provider declares int4/number values. Tag the runtime type before using
 * the shared string-label observer so a string cannot borrow a numeric value's
 * identity. This preserves the declared integer domain, including its usual
 * equality of zero and negative zero; it defines no arbitrary-object encoding.
 */
export function prefixSourceRow({
  id,
  value,
}: {
  id: string | number
  value: unknown
}): SourceRow {
  return { id, label: `${typeof value}:${String(value)}` }
}
