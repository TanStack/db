/**
 * Ids for the rows that a history owns. A driver records relations, not
 * random ids, so two runs of one history must write the same rows: each id
 * is a UUID derived from the history and the row's role in it. Every run
 * deletes its owned rows before it ends, so a later run can reuse them; two
 * different histories get different ids.
 */

// FNV-1a over the text, from a given offset basis.
function fnv1a(text: string, basis: number): number {
  let hash = basis >>> 0
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash
}

/** A version-4-shaped UUID for `role` (such as `user 0`) in `history`. */
export function ownedId(history: unknown, role: string): string {
  const text = `${JSON.stringify(history, (_key, value: unknown) =>
    typeof value === `bigint` ? `${value}n` : value,
  )}\u0000${role}`
  const hex = [0x811c9dc5, 0x01234567, 0x89abcdef, 0x5bd1e995]
    .map((basis) => fnv1a(text, basis).toString(16).padStart(8, `0`))
    .join(``)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
