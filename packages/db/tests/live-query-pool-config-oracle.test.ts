/**
 * This oracle owns core's reading of a hook config's `pool`: which values the
 * two readers every framework hook calls, `prepareLiveQueryValue` and
 * `resolveLiveQueryValue`, accept, and when an accepted config shares one
 * equality partition. It owns `src/live-query-options.ts#configPool` and
 * `src/query/pooled-live-query.ts#pooledLiveQueries`.
 *
 * ```ts
 * resolveLiveQueryValue({ query, pool: pooledLiveQueries })        // → a pooled view: two such queries share one source subscription
 * resolveLiveQueryValue({ query, pool: pooledLiveQueries, autoIndex: undefined }) // → its own live-query Collection
 * resolveLiveQueryValue({ query, pool: { ...pooledLiveQueries } }) // → throws InvalidPoolOptionError
 * prepareLiveQueryValue({ query, pool: true }, undefined)          // → throws InvalidPoolOptionError
 * ```
 *
 * Why does core need its own judgment when every framework hook has one? The
 * framework pooling oracle judges these readers through each adapter's hook,
 * but core's gap check credits only core's oracles, and no other core oracle
 * passes a `pool`. A copy spread from `pooledLiveQueries` carries every own
 * property, so it is the case a property check accepts and an identity check
 * rejects.
 *
 * Two parts decide the outcome. The value is the config's `pool`: the real
 * `pooledLiveQueries`, nothing, `undefined`, or anything else, including an
 * object spread from `pooledLiveQueries`. The options are the keys beside it:
 * nothing, `gcTime`, or an explicit `autoIndex: undefined`.
 *
 * - Pool value: for every reader and every option, a `pool` other than
 *   `pooledLiveQueries`, nothing or `undefined` throws
 *   `InvalidPoolOptionError`, and every other value is accepted.
 * - Pool sharing: for every accepted config read by `resolveLiveQueryValue`,
 *   two queries with the same equality field and different literals hold one
 *   source subscription when the config passes `pooledLiveQueries` beside
 *   nothing or `gcTime`, and two otherwise.
 *
 * The authority is the framework pooling oracle's laws, as decided by Kyle
 * Mathews (GitHub KyleAMathews), 2026-12-11: a copy of the pool, even one
 * spread from it, is not `pooledLiveQueries` and rejects, and a config shares
 * when it holds only `query`, `pool` and `gcTime` (docs/guides/live-queries.md,
 * pooling); docs/errors.md Error 251 names the error.
 *
 * The model reads only the history. The driver builds the config from it,
 * calls the reader, and records the error's name or, for an accepted config
 * read by `resolveLiveQueryValue`, the source's `subscriberCount` while both
 * resolved Collections have a subscriber.
 *
 * Limits: one eager source and `eq` on one field. A `queryKey` beside the
 * pool is a hook key that `prepareLiveQueryValue` strips before the pooling
 * decision, so it stays with the framework pooling oracle, which judges the
 * hooks' whole path; so do rows, publications and release after unmount.
 */
import {
  createCollection,
  eq,
  pooledLiveQueries,
  prepareLiveQueryValue,
  resolveLiveQueryValue,
} from '../src'
import { differs, oracleProperty, pass, violation } from './oracle-property'
import { mockSyncCollectionOptions } from './utils'
import type { InitialQueryBuilder } from '../src'
import type { Observation, Verdict } from './oracle-property'

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------
//
// The finite product of the reader, the pool value and the option beside it.
// Every case is legal, so the whole product runs.

const READERS = [`prepareLiveQueryValue`, `resolveLiveQueryValue`] as const
const VALUES = [
  `pooledLiveQueries`,
  `omitted`,
  `undefined`,
  `look-alike`,
  `true`,
  `false`,
  `null`,
  `zero`,
  `empty object`,
] as const
const BESIDE = [`nothing`, `gcTime`, `undefined autoIndex`] as const
type PoolCase = {
  reader: (typeof READERS)[number]
  value: (typeof VALUES)[number]
  beside: (typeof BESIDE)[number]
}
const cases: Array<PoolCase> = READERS.flatMap((reader) =>
  VALUES.flatMap((value) =>
    BESIDE.map((beside) => ({ reader, value, beside })),
  ),
)

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

type Outcome = { rejected: string | null; subscribers?: number }
const accepted = (value: PoolCase[`value`]) =>
  value === `pooledLiveQueries` || value === `omitted` || value === `undefined`

function poolModel(history: PoolCase): Outcome {
  if (!accepted(history.value)) return { rejected: `InvalidPoolOptionError` }
  if (history.reader === `prepareLiveQueryValue`) return { rejected: null }
  const shares =
    history.value === `pooledLiveQueries` &&
    history.beside !== `undefined autoIndex`
  return { rejected: null, subscribers: shares ? 1 : 2 }
}

const reachedOf = (history: PoolCase) => [
  accepted(history.value) ? `accepted pool` : `rejected pool`,
  ...(history.value === `look-alike` ? [`look-alike pool`] : []),
  ...(history.reader === `resolveLiveQueryValue` &&
  history.value === `pooledLiveQueries`
    ? [
        history.beside === `undefined autoIndex`
          ? `pool beside another option`
          : `shared partition`,
      ]
    : []),
]

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------

type Row = { id: string; team: string }
let sourceSequence = 0
const poolOf = (value: PoolCase[`value`]): Record<string, unknown> => {
  switch (value) {
    case `pooledLiveQueries`:
      return { pool: pooledLiveQueries }
    case `omitted`:
      return {}
    case `undefined`:
      return { pool: undefined }
    case `look-alike`:
      return { pool: { ...pooledLiveQueries } }
    case `true`:
      return { pool: true }
    case `false`:
      return { pool: false }
    case `null`:
      return { pool: null }
    case `zero`:
      return { pool: 0 }
    case `empty object`:
      return { pool: {} }
  }
}
const besideOf = (beside: PoolCase[`beside`]): Record<string, unknown> =>
  beside === `gcTime`
    ? { gcTime: 1 }
    : beside === `undefined autoIndex`
      ? { autoIndex: undefined }
      : {}

async function poolDriver(
  history: PoolCase,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const source = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `pool-config-oracle-${sourceSequence++}`,
      getKey: (row) => row.id,
      initialData: [
        { id: `1`, team: `a` },
        { id: `2`, team: `b` },
      ],
    }),
  )
  const config = (team: string) => ({
    query: (q: InitialQueryBuilder) =>
      q.from({ row: source }).where(({ row }) => eq(row.team, team)),
    ...poolOf(history.value),
    ...besideOf(history.beside),
  })
  const stops: Array<() => void> = []
  const resolved: Array<{ cleanup: () => Promise<void> }> = []
  try {
    if (history.reader === `prepareLiveQueryValue`) {
      prepareLiveQueryValue(config(`a`), undefined)
      observe(`outcome`, { rejected: null })
      return
    }
    for (const team of [`a`, `b`]) {
      const collection = resolveLiveQueryValue(config(team))!
      resolved.push(collection)
      const subscription = collection.subscribeChanges(() => {})
      stops.push(() => subscription.unsubscribe())
    }
    await source.stateWhenReady()
    observe(`outcome`, {
      rejected: null,
      subscribers: source.subscriberCount,
    })
  } catch (error) {
    observe(`outcome`, {
      rejected: error instanceof Error ? error.name : typeof error,
    })
  } finally {
    for (const stop of stops) stop()
    for (const collection of resolved) await collection.cleanup()
    await source.cleanup()
  }
}

// ---------------------------------------------------------------------------
// Checks and registration
// ---------------------------------------------------------------------------
//
// Each law compares the part of the outcome it owns: the value law the
// rejection, the sharing law the subscriber count of an accepted config.

const outcomeOf = (trace: ReadonlyArray<Observation>) =>
  trace.find((entry) => entry.checkpoint === `outcome`)?.value as
    Outcome | undefined

function checkValue(
  _history: PoolCase,
  trace: ReadonlyArray<Observation>,
  expected: Outcome,
): Verdict {
  const seen = outcomeOf(trace)
  if (!seen)
    return violation(`outcome`, `the driver recorded no outcome`, `pool value`)
  return (
    differs(
      `outcome`,
      `pool value`,
      seen.rejected,
      expected.rejected,
      `the reader's answer to this pool value differs from the model`,
    ) ?? pass
  )
}

function checkSharing(
  _history: PoolCase,
  trace: ReadonlyArray<Observation>,
  expected: Outcome,
): Verdict {
  if (expected.subscribers === undefined) return pass
  const seen = outcomeOf(trace)
  return (
    differs(
      `outcome`,
      `pool sharing`,
      seen,
      expected,
      `two accepted queries hold the wrong number of source subscriptions`,
    ) ?? pass
  )
}

const corruptOutcome =
  (edit: (seen: Outcome) => Outcome) => (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) =>
      entry.checkpoint === `outcome`
        ? { ...entry, value: edit(entry.value as Outcome) }
        : entry,
    )
const label = (history: PoolCase) =>
  `${history.reader} with pool ${history.value} beside ${history.beside}`
const states = [
  `accepted pool`,
  `rejected pool`,
  `look-alike pool`,
  `shared partition`,
  `pool beside another option`,
]
const LIMITS = `One eager source and eq on one field; the options beside the pool are gcTime and an explicit undefined autoIndex. queryKey, rows, publications and release after unmount stay with the framework pooling oracle.`

oracleProperty({
  id: `live-query.pool-config.value`,
  owns: [
    `src/live-query-options.ts#configPool`,
    `src/query/pooled-live-query.ts#pooledLiveQueries`,
  ],
  law: {
    statement: `For prepareLiveQueryValue and resolveLiveQueryValue and every option beside it, a hook config's pool other than pooledLiveQueries, nothing or undefined, a copy spread from it included, throws InvalidPoolOptionError, and every other value is accepted.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-11: a copy of pooledLiveQueries, even one spread from it, is not pooledLiveQueries and rejects; docs/errors.md Error 251 (InvalidPoolOptionError); AGENTS.md: a contract contradiction fails at the boundary.`,
    limits: LIMITS,
  },
  histories: { enumerated: cases, states },
  label,
  model: poolModel,
  reached: (history) => reachedOf(history),
  driver: poolDriver,
  check: checkValue,
  calibrations: [
    {
      name: `a reader accepts a look-alike pool`,
      law: `pool value`,
      history: {
        enumerated: label({
          reader: `resolveLiveQueryValue`,
          value: `look-alike`,
          beside: `nothing`,
        }),
      },
      corrupt: corruptOutcome(() => ({ rejected: null, subscribers: 1 })),
    },
    {
      name: `a reader rejects pooledLiveQueries`,
      law: `pool value`,
      history: {
        enumerated: label({
          reader: `prepareLiveQueryValue`,
          value: `pooledLiveQueries`,
          beside: `gcTime`,
        }),
      },
      corrupt: corruptOutcome(() => ({ rejected: `InvalidPoolOptionError` })),
    },
    {
      name: `the driver records no outcome`,
      law: `pool value`,
      history: {
        enumerated: label({
          reader: `prepareLiveQueryValue`,
          value: `true`,
          beside: `nothing`,
        }),
      },
      corrupt: (trace) =>
        trace.filter((entry) => entry.checkpoint !== `outcome`),
    },
  ],
})

oracleProperty({
  id: `live-query.pool-config.sharing`,
  owns: [
    `src/live-query-options.ts#configPool`,
    `src/query/pooled-live-query.ts#pooledLiveQueries`,
  ],
  law: {
    statement: `For every config that resolveLiveQueryValue accepts, two queries with the same equality field and different literals hold one source subscription when the config passes pooledLiveQueries beside nothing or gcTime, and two otherwise.`,
    authority: `docs/guides/live-queries.md, pooling ("A pooled config can contain only query, pool, and gcTime ... Any other option, including ... an explicitly supplied undefined field, compiles its own Collection"); decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-11: the sharing law takes the guide's rule.`,
    limits: LIMITS,
  },
  histories: { enumerated: cases, states },
  label,
  model: poolModel,
  reached: (history) => reachedOf(history),
  driver: poolDriver,
  check: checkSharing,
  calibrations: [
    {
      name: `a pooled config compiles its own Collection`,
      law: `pool sharing`,
      history: {
        enumerated: label({
          reader: `resolveLiveQueryValue`,
          value: `pooledLiveQueries`,
          beside: `gcTime`,
        }),
      },
      corrupt: corruptOutcome((seen) => ({ ...seen, subscribers: 2 })),
    },
    {
      name: `a config beside another option shares the partition`,
      law: `pool sharing`,
      history: {
        enumerated: label({
          reader: `resolveLiveQueryValue`,
          value: `pooledLiveQueries`,
          beside: `undefined autoIndex`,
        }),
      },
      corrupt: corruptOutcome((seen) => ({ ...seen, subscribers: 1 })),
    },
  ],
})
