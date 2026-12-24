/**
 * Law 2 of the multi-tab Electric owner: after successful recovery and source
 * catch-up, durable rows and every open eager Collection equal the source head.
 * The source head comes from the provider. An established eager source result
 * also constrains subsequent publications under the #2209 decision. These
 * judgments know no cursor, coordinator, or storage algorithm.
 *
 * The Node driver supplies its independent server log; the Chromium/real SDK
 * driver supplies PostgreSQL rows. Both use the settled-row and ordered
 * publication judgments. The inputs cover eager sources without optimism.
 *
 * This module owns the independent model and refinement check: the source head
 * predicts both durable and public rows, ignoring row order but retaining every
 * row occurrence and requiring each tab to be ready. The legal history grammar
 * and Node production driver live in multi-tab-electric-oracle.test.ts. The
 * receiving grammar and Chromium driver live in
 * ../e2e/electric-source-prefix-witness.opfs.spec.ts and its page module.
 * Each driver calls this comparison after recovery and complete source delivery.
 */

export type SourceRow = { id: string | number; label: string; extra?: string }
export type SourcePublication = {
  exposed: Array<SourceRow>
  subscriber: Array<SourceRow>
  wrongKey?: { key: SourceRow[`id`]; id: SourceRow[`id`] }
}

function canonicalRows(rows: ReadonlyArray<SourceRow>): Array<SourceRow> {
  return rows
    .map(({ id, label, extra }) => ({ id, label, extra }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
}

/** A source publication must be one of the complete source results owed at
 * this cut. Checking the trace keeps a later correction from hiding a stale
 * publication, even when the final durable and exposed rows agree. */
export function sourcePublicationViolation(
  allowed: ReadonlyArray<ReadonlyArray<SourceRow>>,
  publications: ReadonlyArray<ReadonlyArray<SourceRow>>,
): string | undefined {
  const results = allowed.map((rows) => JSON.stringify(canonicalRows(rows)))
  let previous = 0
  for (const rows of publications) {
    const current = results.indexOf(
      JSON.stringify(canonicalRows(rows)),
      previous,
    )
    if (current < 0)
      return `publication differs from the established source results: ${JSON.stringify({ allowed, actual: rows })}`
    previous = current
  }
  return undefined
}

/** Fold actual change messages from the subscribed baseline. Verify both this
 * subscriber's state and the Collection base read in each callback. */
export function recordSourcePublications(
  baseline: ReadonlyArray<SourceRow>,
  includeExtra = false,
) {
  const rows = new Map(baseline.map((row) => [row.id, row]))
  const trace: Array<SourcePublication> = []
  return {
    record: (
      changes: ReadonlyArray<{
        type: `insert` | `update` | `delete`
        key: SourceRow[`id`]
        value: SourceRow
      }>,
      exposed: Array<SourceRow>,
    ) => {
      let wrongKey: SourcePublication[`wrongKey`]
      for (const change of changes) {
        if (change.key !== change.value.id)
          wrongKey ??= { key: change.key, id: change.value.id }
        if (change.type === `delete`) rows.delete(change.key)
        else
          rows.set(change.key, {
            id: change.value.id,
            label: change.value.label,
            ...(includeExtra ? { extra: change.value.extra } : {}),
          })
      }
      trace.push({ exposed, subscriber: [...rows.values()], wrongKey })
    },
    rows: () => [...rows.values()],
    take: () => trace.splice(0),
    read: () => [...trace],
  }
}

export function sourceSubscriberViolation(
  allowed: ReadonlyArray<ReadonlyArray<SourceRow>>,
  trace: ReadonlyArray<SourcePublication>,
): string | undefined {
  for (const { exposed, subscriber, wrongKey } of trace) {
    if (wrongKey)
      return `subscriber change key differs from its row identity: ${JSON.stringify(wrongKey)}`
    const difference = sourcePublicationViolation([exposed], [subscriber])
    if (difference) return difference
  }
  return sourcePublicationViolation(
    allowed,
    trace.map(({ exposed }) => exposed),
  )
}

/** Compare durable rows and ready tabs with the independently supplied head. */
export function sourceHeadViolation(
  sourceHead: ReadonlyArray<SourceRow>,
  observation: {
    durableRows: ReadonlyArray<SourceRow>
    tabs: ReadonlyArray<{
      status: string
      rows: ReadonlyArray<SourceRow>
      error?: unknown
    }>
  },
): string | undefined {
  // Source-head equality is independent of how storage orders or repairs
  // interleaved commits. Readiness is supplied by each tab's own source.
  const expected = canonicalRows(sourceHead)
  if (
    JSON.stringify(canonicalRows(observation.durableRows)) !==
    JSON.stringify(expected)
  ) {
    return `durable rows differ from source head: ${JSON.stringify({ expected, actual: observation.durableRows })}`
  }
  for (const [index, tab] of observation.tabs.entries()) {
    if (
      tab.status !== `ready` ||
      tab.error !== undefined ||
      JSON.stringify(canonicalRows(tab.rows)) !== JSON.stringify(expected)
    ) {
      return `tab ${index} differs from ready source head: ${JSON.stringify({ expected, actual: tab })}`
    }
  }
  return undefined
}

// Owns nothing: this module holds the model and check only. The production
// path is driven by the multi-tab Electric test (multi-tab-electric-oracle.test.ts), which declares the owned entry.
