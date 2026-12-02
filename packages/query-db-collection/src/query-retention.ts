import type { PersistedQueryRetentionEntry } from './query-extensions'

// Both startup paths admit the same immutable retention metadata. Parsing
// returns the record without allocating a second copy or changing its values.
export function parsePersistedQueryRetentionEntry(
  value: unknown,
  expectedHash: string,
): PersistedQueryRetentionEntry | undefined {
  if (!value || typeof value !== `object`) return undefined
  const record = value as Record<string, unknown>
  if (
    record.queryHash === expectedHash &&
    (record.mode === `until-revalidated` ||
      (record.mode === `ttl` &&
        typeof record.expiresAt === `number` &&
        Number.isFinite(record.expiresAt)))
  )
    return record as PersistedQueryRetentionEntry
  return undefined
}
