/**
 * The independent judgment of `hasAppliedSourcePrefix` over one authored
 * durable source log. Test-free, so the receiving oracle file and any other
 * host can share it.
 *
 * The log is a sequence of durable transactions. A source edge advances the
 * collection's progress key K from the previous token to a new one; a reset is
 * a source edge that replaces the persisted baseline (a truncate); an
 * unsourced write carries no source progress; an other-key edge advances a
 * second progress key. A query names a callback by its start `from` and its
 * end `through`, and the keys that callback found missing.
 *
 * The rules follow the capability contract: "The source callback ending at
 * `through` was applied, and every missing key was deleted by that callback or
 * by a later transaction in the same certified source prefix." The November 25
 * decision limits the proof to one eager shape with a certified shared source
 * position, and says a retained journal proves exact endpoints. A stale schema
 * descriptor's durable operation rejects. Physical loss that storage did not
 * track gives no omission authority. The model never reads production; it
 * folds the authored log.
 */

export const sourcePrefixKeys = [`a`, `b`] as const
export type SourcePrefixKey = (typeof sourcePrefixKeys)[number]
/** A key the source never wrote: no transaction can have deleted it. */
export const unprovenKey = `z`
/** A filler key that no query names. */
export const fillerKey = `c`

export type KeyAction = `none` | `insert` | `delete`
export type EdgeEntry = {
  kind: `edge`
  a: KeyAction
  b: KeyAction
}
export type ResetEntry = {
  kind: `reset`
  /** The keys of the replacement baseline. */
  a: boolean
  b: boolean
}
/** A write that interrupts the source-edge journal. */
export type InterruptEntry =
  | { kind: `unsourced` }
  | { kind: `other-key` }
  | { kind: `reset`; a: false; b: false }
export type LogEntry = EdgeEntry | ResetEntry | InterruptEntry

export type SourcePrefixContractHistory = {
  target: `eager` | `managed`
  /** A newer schema resolution replaced this adapter; eager targets only. */
  stale: boolean
  progressKey: `known` | `unknown`
  /** Entries before the one whose endpoint is `from`. */
  prelude: Array<EdgeEntry | ResetEntry | { kind: `unsourced` }>
  /** The entry whose endpoint is `from`: an edge or a reset. */
  start: EdgeEntry | ResetEntry
  /**
   * Source edges strictly between `from` and `through`. They write only the
   * filler key: a deletion of a requested key inside the callback is outside
   * this domain (see the limits).
   */
  between: number
  /** The entry whose endpoint is `through`. */
  through: EdgeEntry
  /** Entries after `through`; at most one interrupts the journal. */
  after: Array<EdgeEntry>
  interrupt?: { at: number; entry: InterruptEntry }
  query: `callback` | `exact` | `ahead`
  missing: { a: boolean; b: boolean; unproven: boolean }
  /** appliedTxPruneMaxRows; the default keeps every row of this log. */
  prune?: number
  /** A raw DELETE of this key after the log, which SQLite's key trigger sees. */
  rawLoss?: SourcePrefixKey
}

export type ResolvedEntry =
  | {
      kind: `edge` | `reset`
      token: string
      inserts: ReadonlyArray<string>
      deletes: ReadonlyArray<string>
    }
  | { kind: `unsourced`; inserts: ReadonlyArray<string> }
  | { kind: `other-key`; token: string }

export type ResolvedQuery = {
  from: string
  through: string
  missingKeys: ReadonlyArray<string>
}

const edgeWrites = (entry: EdgeEntry) => ({
  inserts: sourcePrefixKeys.filter((key) => entry[key] === `insert`),
  deletes: sourcePrefixKeys.filter((key) => entry[key] === `delete`),
})

/**
 * The authored log in commit order, with K tokens numbered in order. The
 * entry index of `from`, of `through`, and of the end follow from it.
 */
export function resolveSourcePrefixLog(history: SourcePrefixContractHistory): {
  entries: Array<ResolvedEntry>
  fromIndex: number
  throughIndex: number
  query: ResolvedQuery
} {
  const entries: Array<ResolvedEntry> = []
  let sourceTokens = 0
  let otherTokens = 0
  const push = (entry: LogEntry | { kind: `filler` }) => {
    if (entry.kind === `filler`)
      entries.push({
        kind: `edge`,
        token: `t${++sourceTokens}`,
        inserts: [fillerKey],
        deletes: [],
      })
    else if (entry.kind === `edge`)
      entries.push({
        kind: `edge`,
        token: `t${++sourceTokens}`,
        ...edgeWrites(entry),
      })
    else if (entry.kind === `reset`)
      entries.push({
        kind: `reset`,
        token: `t${++sourceTokens}`,
        inserts: sourcePrefixKeys.filter((key) => entry[key]),
        deletes: [],
      })
    else if (entry.kind === `unsourced`)
      entries.push({ kind: `unsourced`, inserts: [fillerKey] })
    else entries.push({ kind: `other-key`, token: `o${++otherTokens}` })
  }
  for (const entry of history.prelude) push(entry)
  push(history.start)
  const fromIndex = entries.length - 1
  for (let index = 0; index < history.between; index++) push({ kind: `filler` })
  push(history.through)
  const throughIndex = entries.length - 1
  history.after.forEach((entry, index) => {
    if (history.interrupt?.at === index) push(history.interrupt.entry)
    push(entry)
  })
  if (
    history.interrupt !== undefined &&
    history.interrupt.at >= history.after.length
  )
    push(history.interrupt.entry)
  const tokenOf = (index: number) => {
    const entry = entries[index]!
    if (entry.kind === `edge` || entry.kind === `reset`) return entry.token
    throw new Error(`entry ${index} has no source token`)
  }
  const current = `t${sourceTokens}`
  // An interrupting write inside the callback's prefix is in this domain only
  // beside a key that the source never wrote: every reading of the contract
  // then refuses, so the history judges the walk past that write without
  // deciding whether such a write breaks an otherwise certified prefix.
  const missingKeys = [
    ...sourcePrefixKeys.filter((key) => history.missing[key]),
    ...(history.missing.unproven || history.interrupt !== undefined
      ? [unprovenKey]
      : []),
  ]
  const query: ResolvedQuery =
    history.query === `exact`
      ? { from: current, through: current, missingKeys: [] }
      : history.query === `ahead`
        ? {
            from: tokenOf(fromIndex),
            through: `t${sourceTokens + 1}`,
            missingKeys,
          }
        : {
            from: tokenOf(fromIndex),
            through: tokenOf(throughIndex),
            missingKeys,
          }
  return { entries, fromIndex, throughIndex, query }
}

export type SourcePrefixExpectation =
  { kind: `proof`; value: boolean; reason: string } | { kind: `rejects` }

/** Which rows storage holds after the log, and whether a loss went untracked. */
export function sourcePrefixStoredKeys(history: SourcePrefixContractHistory) {
  const { entries } = resolveSourcePrefixLog(history)
  const rows = new Set<string>()
  for (const entry of entries) {
    if (entry.kind === `other-key`) continue
    if (entry.kind === `reset`) rows.clear()
    for (const key of entry.inserts) rows.add(key)
    if (entry.kind !== `unsourced`)
      for (const key of entry.deletes) rows.delete(key)
  }
  const untrackedLoss =
    history.rawLoss !== undefined && rows.delete(history.rawLoss)
  return { rows, untrackedLoss }
}

export function sourcePrefixContractModel(
  history: SourcePrefixContractHistory,
): SourcePrefixExpectation {
  // A stale schema descriptor's durable operation rejects (schema-factory law).
  // A stale descriptor is in this domain only with an eager target.
  if (history.stale && history.target === `eager`) return { kind: `rejects` }
  const no = (reason: string): SourcePrefixExpectation => ({
    kind: `proof`,
    value: false,
    reason,
  })
  // The November 25 decision certifies one eager shape's shared position.
  if (history.target === `managed`) return no(`managed target`)
  // No progress key means no applied callback to prove.
  if (history.progressKey === `unknown`) return no(`unknown progress key`)
  const { entries, fromIndex, throughIndex, query } =
    resolveSourcePrefixLog(history)
  const { rows, untrackedLoss } = sourcePrefixStoredKeys(history)
  // Untracked physical loss gives no omission authority.
  if (query.missingKeys.length > 0 && untrackedLoss)
    return no(`untracked physical loss`)
  // A key that storage holds was not omitted.
  if (query.missingKeys.some((key) => rows.has(key)))
    return no(`missing key present`)
  // The current token identifies the last applied callback by itself: a
  // callback that ends there was applied, and with no missing key nothing
  // else needs proof, whatever the journal still holds.
  const current = [...entries]
    .reverse()
    .find((entry) => entry.kind === `edge` || entry.kind === `reset`)
  if (
    query.missingKeys.length === 0 &&
    current !== undefined &&
    `token` in current &&
    query.through === current.token
  )
    return {
      kind: `proof`,
      value: true,
      reason: history.query === `exact` ? `exact identity` : `current through`,
    }
  // A callback that has not been applied yet is not covered.
  if (history.query === `ahead`) return no(`through not applied`)
  // The retained journal proves the endpoints of every entry after `from`.
  const span = entries.slice(fromIndex + 1)
  const retained = history.prune ?? Number.POSITIVE_INFINITY
  if (span.length > retained) return no(`journal pruned`)
  // A deletion counts from the transaction ending at `through` onward.
  const deleted = new Set(
    entries
      .slice(throughIndex)
      .flatMap((entry) => (entry.kind === `edge` ? entry.deletes : [])),
  )
  if (!query.missingKeys.every((key) => deleted.has(key)))
    return no(`missing key not deleted from through onward`)
  return { kind: `proof`, value: true, reason: `covered` }
}
