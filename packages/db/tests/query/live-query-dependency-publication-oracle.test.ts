/**
 * After an optimistic transaction, a join over source or live-query
 * Collections must publish the current rows in one batch when they change.
 * This covers dependency lookup in `src/query/live/collection-registry.ts`, the
 * graph scheduling in `src/query/live/graph-scheduler.ts`, and
 * `CollectionConfigBuilder.scheduleGraphRun`, which a dependent calls.
 *
 * ```ts
 * tx.mutate(() => { B.insert({ id: 1 }); A.insert({ id: 1 }) })
 *                   // → joined.subscribeChanges(cb): cb runs once, with insert { a: 1, b: 1 }
 *                   // → createEffect({ query, onBatch }): onBatch runs once, with enter { a: 1, b: 1 }
 *                   // → the same, whether `inner` came from createLiveQueryCollection,
 *                   //   createCollection(liveQueryCollectionOptions(...)), the same options
 *                   //   spread with other utils, or DbClient.collection()
 * ```
 *
 * Why does the order of two writes in one transaction matter? `joined` full
 * joins `inner`, a live-query Collection over A, with B. The write to B queues
 * `joined`'s graph run first. The write to A queues `inner`'s run after it. If
 * `joined` ran in queue order, it would publish `{ a: null, b: 1 }`, and then
 * retract that row when `inner` published A's row: two batches, and a row that
 * no state of the sources ever held.
 *
 * Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-08: replacing
 * utils is a supported path. The builder travels on the options' `sync` object,
 * so a wrapper that builds a new `sync` object without the options' symbol
 * keys, such as
 * `createCollection({ ...options, sync: { sync: options.sync.sync } })`, gives
 * a Collection whose readers schedule it as a plain source; a spread of the
 * options' `sync` keeps the builder. Decision by Kyle Mathews (GitHub
 * KyleAMathews), 2026-12-10: that wrapper is outside the supported paths.
 *
 * For direct joins, a pair can keep its IDs as both join values move.
 * Inserting a sibling before or after the move must give the same rows.
 * Two siblings can also lose their last match while only one changes
 * payload. Both must appear with their final values.
 *
 * Replay writes over two maps, joining by ID for nested readers and
 * by value for direct readers. A reader that starts inside the
 * first transaction starts over empty sources. Over existing rows, such a
 * reader owes what it owes outside a transaction: the rows when it was
 * created, then one batch for the transaction (decision by Kyle Mathews,
 * GitHub KyleAMathews, 2026-12-10). An Effect does that. A subscriber shows
 * only the rows after the write, a known defect (#2547), and this model counts
 * every batch inside the first transaction toward it, so it cannot judge that
 * start yet. Compare the Collection, subscription and Effect at start and
 * each `mutate()` return. A change owes one nonempty batch per reader,
 * an unchanged result at most one. A direct Effect update must carry
 * the preceding projection for the same source IDs.
 *
 * Only optimistic writes to ready local Collections are covered. The
 * deferred paths use the adapter API because `preloadLiveQuery()` keeps
 * its Collection private. Includes, pooling and scheduling work (#2534)
 * are outside this oracle.
 */
import { describe } from 'vitest'
import { oracleProperty } from '../oracle-property.js'
import {
  atomicPublicationLaw,
  check,
  constructions,
  deferredStartStates,
  deferredStarts,
  diamondReaderFirstState,
  driver,
  historyArb,
  joinKinds,
  lostMatchStates,
  model,
  readerFirstStates,
  valueJoinArb,
  withLostMatch,
  withLostSiblingMatch,
  withMovingPair,
  withReaderFirstOpening,
} from './live-query-dependency-publication-oracle.js'
import type {
  Expected,
  History,
  Reading,
  ValueJoin,
} from './live-query-dependency-publication-oracle.js'

describe(`live-query dependency publication`, () => {
  const sides = [`A`, `B`] as const
  oracleProperty<History, Expected>({
    id: `live-query-dependency.atomic-publication`,
    law: {
      statement: `After each optimistic transaction, a live-query Collection or Effect that reads another live-query Collection has published at most one change batch, exactly one when its rows changed, and its rows equal the full join of its source Collections' rows, however each live-query Collection was built.`,
      authority: `The scheduler's single-batch promise (#628), graph turn step 7 of src/query/live/ARCHITECTURE.md, the glossary's atomic publication, and the source-health law that a live-query Collection's behavior does not depend on how it was built.`,
      limits: `One optimistic transaction that never commits, checked after each transaction's mutate() call, over two ready local source Collections that may hold rows when readers start before the transactions, two keys, a full join through one level of live-query nesting (chain or diamond), the four public construction paths (a wrapper that builds a new sync object without the options' symbol keys is outside them, decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-10), and a reader started before the transactions or by the client's deferred start inside a transaction or a change publication; includes, pooled live queries, and sync transactions are outside it.`,
    },
    owns: [
      `src/query/live/collection-registry.ts`,
      `src/query/live/graph-scheduler.ts`,
      `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.scheduleGraphRun`,
      `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.getSyncConfig`,
    ],
    histories: {
      arbitrary: historyArb,
      runs: 40,
      fixedSeeds: [2483],
      states: [
        ...Object.values(readerFirstStates),
        diamondReaderFirstState,
        ...Object.values(deferredStartStates),
        ...Object.values(lostMatchStates),
      ],
      fixed: sides.map((side) => ({
        name: `update ${side} after deleting its match`,
        history: withLostMatch(
          {
            shape: `chain`,
            inner: `standalone`,
            joined: `standalone`,
            seed: [],
            transactions: [],
          },
          side,
        ),
      })),
      constructed: [
        ...sides.map((side) => ({
          name: lostMatchStates[side],
          enters: [lostMatchStates[side]],
          build: (generated: History) => withLostMatch(generated, side),
        })),
        ...constructions.map((inner) => ({
          name: `B before A in a chain, inner ${inner}`,
          enters: [readerFirstStates[inner]],
          build: (generated: History): History => ({
            ...withReaderFirstOpening(generated),
            shape: `chain`,
            inner,
          }),
        })),
        {
          name: `B before A in a diamond`,
          enters: [diamondReaderFirstState],
          build: (generated: History): History => ({
            ...withReaderFirstOpening(generated),
            shape: `diamond`,
          }),
        },
        ...deferredStarts.map((joined) => ({
          name: `joined reader started by ${joined}, inner client`,
          enters: [deferredStartStates[joined]],
          build: (generated: History): History => ({
            ...generated,
            inner: `client`,
            joined,
            seed:
              joined === `preload-in-transaction`
                ? []
                : generated.seed.length > 0
                  ? generated.seed
                  : [{ source: `A`, key: 1, value: 0 }],
          }),
        })),
      ],
    },
    model,
    driver,
    check,
    calibrations: [
      {
        name: `a reader that publishes each write of a transaction`,
        law: atomicPublicationLaw,
        difference: `batches in this transaction`,
        history: { constructed: `B before A in a chain, inner standalone` },
        driver: (history, observe) => driver(history, observe, true),
      },
    ],
  })
})

const movingPair = (kind: ValueJoin[`kind`]) =>
  `${kind} join retains a pair across a change of join value`

const moveOrder = (kind: ValueJoin[`kind`], first: boolean) =>
  `${kind} pair moves ${first ? `after` : `before`} the insert`
const siblingCases = [
  [`left`, `A`],
  [`right`, `B`],
  [`full`, `A`],
  [`full`, `B`],
] as const
const lostSiblingMatch = (kind: ValueJoin[`kind`], side: `A` | `B`) =>
  `${kind} join loses the last match of two ${side} rows while one changes payload`

// Snapshots alone cannot distinguish the two insert orders.
function joinStates(
  { kind, seed, transactions }: ValueJoin,
  expected: Expected,
) {
  const states = new Set<string>()
  let previous = expected.start
  for (const [index, { rows }] of expected.transactions.entries()) {
    for (const { aId, bId, aValue } of previous) {
      if (aId === null || bId === null) continue
      const moved = rows.find((row) => row.aId === aId && row.bId === bId)
      if (!moved || moved.aValue === aValue) continue
      states.add(movingPair(kind))
      if (index !== 0 || seed.some((w) => w.source === `A` && w.key !== aId))
        continue
      const arrivals = transactions[0]!.filter((w) => w.value === moved.aValue)
      const insert = arrivals.findIndex(
        (w) => w.source === `A` && w.key !== aId,
      )
      const left = arrivals.findIndex((w) => w.source === `A` && w.key === aId)
      const right = arrivals.findIndex((w) => w.source === `B` && w.key === bId)
      if (insert < 0 || left < 0 || right < 0) continue
      if (insert < left && insert < right) states.add(moveOrder(kind, true))
      if (insert > left && insert > right) states.add(moveOrder(kind, false))
    }
    for (const [join, side] of siblingCases) {
      if (kind !== join || previous.length !== 2 || rows.length !== 2) continue
      const id = side === `A` ? `aId` : `bId`
      const peer = side === `A` ? `bId` : `aId`
      const group = side === `A` ? `aValue` : `bValue`
      const payload = side === `A` ? `aPayload` : `bPayload`
      const match = previous[0]![peer]
      if (match === null || previous[1]![peer] !== match) continue
      let retained = 0
      let changed = 0
      for (const row of rows) {
        const old = previous.find((r) => r[id] === row[id])
        if (row[peer] !== null || !old || row[group] !== old[group]) continue
        retained++
        if (row[payload] !== old[payload]) changed++
      }
      if (retained === 2 && changed === 1)
        states.add(lostSiblingMatch(kind, side))
    }
    previous = rows
  }
  return states
}

const joinCases = [
  ...joinKinds.flatMap((kind) =>
    [true, false].map((first) => ({
      name: moveOrder(kind, first),
      enters: [movingPair(kind), moveOrder(kind, first)],
      build: (generated: ValueJoin) => withMovingPair(generated, kind, first),
    })),
  ),
  ...siblingCases.map(([kind, side]) => ({
    name: lostSiblingMatch(kind, side),
    enters: [lostSiblingMatch(kind, side)],
    build: (generated: ValueJoin) =>
      withLostSiblingMatch(generated, kind, side),
  })),
]

oracleProperty<ValueJoin, Expected>({
  id: `live-query-dependency.join-value`,
  law: {
    statement: `After each optimistic transaction, a joined live-query Collection and Effect publish the same rows as a fresh join, with at most one change batch and exactly one when the result changes. Each Effect update carries the preceding row as previousValue.`,
    authority: `Joins, composite result keys and Delta Events in docs/guides/live-queries.md, #628 and publication law 9 of src/query/live/ARCHITECTURE.md.`,
    limits: `Two local sources with two IDs each, two join values and two independent payloads, direct inner, left, right and full equality joins with default keys. Checked after preload and each mutate() before settlement.`,
  },
  owns: [
    `src/query/live/graph-scheduler.ts`,
    `src/query/live/collection-config-builder.ts#accumulateChanges`,
    `src/query/effect.ts#accumulateEffectChanges`,
  ],
  histories: {
    arbitrary: valueJoinArb,
    runs: 40,
    fixedSeeds: [2530],
    states: [...new Set(joinCases.flatMap(({ enters }) => enters))],
    fixed: [
      {
        name: `a second row enters the destination before the pair moves`,
        history: withMovingPair(
          { kind: `inner`, seed: [], transactions: [] },
          `inner`,
          true,
        ),
      },
    ],
    constructed: joinCases,
  },
  reached: (history, _trace, expected) => joinStates(history, expected),
  model,
  driver,
  check,
  calibrations: [
    {
      name: `a reader that retains the starting rows`,
      law: atomicPublicationLaw,
      history: { constructed: `inner pair moves after the insert` },
      difference: `the joined rows`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `transaction 0`
            ? {
                ...entry,
                value: trace.find((x) => x.checkpoint === `start`)!.value,
              }
            : entry,
        ),
    },
    {
      name: `an Effect that reports the new value as its previousValue`,
      law: atomicPublicationLaw,
      history: { constructed: `inner pair moves after the insert` },
      difference: `the Effect's previousValue`,
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `transaction 0`) return entry
          const reading = entry.value as Reading
          if (`thrown` in reading) return entry
          const effect = structuredClone(reading.effect)
          for (const update of effect.updates)
            update.previousValue = update.value
          return { ...entry, value: { ...reading, effect } }
        }),
    },
  ],
})
