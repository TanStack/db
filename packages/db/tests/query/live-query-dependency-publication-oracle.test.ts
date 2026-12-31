/**
 * This oracle owns the atomic publication of a live-query Collection, or an
 * Effect, that reads another live-query Collection: one optimistic transaction
 * that writes several of its source Collections publishes one change batch. It
 * owns the dependency lookup in `src/query/live/collection-registry.ts`, the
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
 * Two parts prevent it. The dependency lookup finds the graph builder behind
 * each source Collection that is a live-query Collection. The graph scheduler
 * queues that dependency's run before the reader's in the same transaction, and
 * runs the reader only after it. The lookup must find the builder however the
 * live-query Collection was built: `createLiveQueryCollection`,
 * `createCollection(liveQueryCollectionOptions(...))`,
 * `createCollection({ ...liveQueryCollectionOptions(...), utils })`, which
 * replaces the options' utils, and `DbClient.collection(collectionOptions(id, ()
 * => liveQueryCollectionOptions(...)))` all build the same live query. Decision
 * by Kyle Mathews (GitHub KyleAMathews), 2026-12-08: the spread that replaces
 * utils is a supported path. The builder travels on the options' `sync` object,
 * so a wrapper that builds a new `sync` object without the options' symbol
 * keys, such as
 * `createCollection({ ...options, sync: { sync: options.sync.sync } })`, gives
 * a Collection whose readers schedule it as a plain source; a spread of the
 * options' `sync` keeps the builder. Decision by Kyle Mathews (GitHub
 * KyleAMathews), 2026-12-10: that wrapper is outside the supported paths.
 *
 * The lookup also finds a dependency that has not started.
 * `DbClient.preloadLiveQuery()` and a framework render defer the sync start of
 * each Collection that the client binds from a descriptor, start the reader,
 * then resume those starts. A reader that starts that way inside a scheduling
 * context, a transaction's `mutate()` callback or a change publication,
 * schedules a dependency whose sync start is deferred. That dependency has no
 * graph to run yet, so the scheduler leaves it out, and it schedules its own
 * runs when it starts. The law holds there too, and the reader's start must
 * not throw.
 *
 * The law: for every history of optimistic transactions over A and B, after
 * each transaction a reader has published at most one change batch, exactly one
 * when the joined rows changed, and the rows rebuilt from its batches equal the
 * full join of A's and B's rows. The authority is the scheduler's single-batch
 * promise (#628: a transaction that touches several source Collections gives one
 * batch of changes from a live query), graph turn step 7 of
 * `src/query/live/ARCHITECTURE.md` (dependent live-query graphs run through the
 * transaction-scoped scheduler), the glossary's atomic publication, and the
 * source-health law that a live-query Collection's behavior does not depend on
 * how it was built. A reader that breaks the law shows its subscriber, or the
 * Effect's handler, a joined row with one side missing, then a retraction. When
 * the readers have started, before the transactions, their rows equal the join
 * of the rows the sources already held; how many batches carry those rows is
 * not part of the law. A callback with no changes shows no row, so it is not a
 * change batch here.
 *
 * The model replays the writes over two maps, starting from the rows the
 * sources hold when their sync runs start, and full joins them by id. The
 * history chooses the shape (`chain` joins `inner` with B; `diamond` joins
 * `inner` with a second live-query Collection over B), the path that built
 * each live-query Collection, up to three source rows, and up to six
 * transactions of up to four writes. The joined reader has two more paths, the
 * client's deferred start: inside the first transaction's `mutate()` callback,
 * before its writes, or inside a change publication of another Collection,
 * before the transactions. On these paths the client's binding builds the
 * reader with `createLiveQueryCollection`. A reader that starts inside the
 * first transaction starts over empty sources. Over existing rows, such a
 * reader owes what it owes outside a transaction: the rows when it was
 * created, then one batch for the transaction (decision by Kyle Mathews,
 * GitHub KyleAMathews, 2026-12-10). An Effect does that. A subscriber shows
 * only the rows after the write, a known defect (#2547), and this model counts
 * every batch inside the first transaction toward it, so it cannot judge that
 * start yet. A write sets or deletes one
 * of two keys; the driver turns it into an insert, update, or delete from the
 * history alone. One set of constructed histories opens with B's write before
 * A's in a chain, once for each path that built `inner`, and once in a
 * diamond. A diamond does not separate a reader that ignores its
 * dependencies, which publishes once there because it runs after both inner
 * queries publish; it checks that both dependencies changing in one
 * transaction still give one batch. Each side also changes value while its
 * match disappears in the same transaction. The unmatched row must carry
 * the new value (#2530). Another set starts the joined reader on
 * each deferred path over a `DbClient`-built `inner`, the only path whose sync
 * start the client defers, with a source row before the transactions. The
 * driver measures that state: the client's binding deferred the sync start of
 * `inner`. The production driver reads each reader's batches, through
 * `subscribeChanges` with the initial state on the joined live-query Collection
 * and `onBatch` on an Effect over the same query, and its rows. The check
 * compares them with the model once the readers have started and when each
 * transaction's `tx.mutate()` call returns.
 *
 * A direct reader also joins on a mutable value. The same pair of source
 * IDs can still match after both values move, even when another row has
 * already entered the destination. The public key stays the same, but the
 * reader must publish the new values. The direct histories check all four
 * join types against a nested loop at the same checkpoints. The join
 * field and payload vary independently. Two rows can lose their last
 * match while only one changes payload. An Effect update must also show
 * the previous projection of the pair, even when it moves to a new key.
 *
 * Limits for nested readers: one transaction that never commits (it rolls back at the end), so
 * the check runs after each history transaction's `mutate()` call and not
 * after a commit; ready local source Collections; one level of live-query
 * nesting; two keys; and a full join. The deferred paths follow the steps of
 * `DbClient.preloadLiveQuery()` through the public adapter API; they do not
 * call `preloadLiveQuery()`, whose Collection is not public. A dependency read inside an include, a
 * pooled live query, and a sync transaction outside an optimistic transaction
 * are outside this oracle. No law here judges scheduling work. A shared
 * ancestor is scheduled once per path that reaches it (#2534).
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
      // Both former known-defect histories now use the ordinary comparison.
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
          // Before the transactions, a source row that the deferred inner
          // query must load when it starts. Inside the first transaction,
          // the grammar starts over empty sources.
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

// A moved pair is identified by its source IDs across both snapshots.
// A newly matched pair by itself cannot expose an obsolete value.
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

// The two opening transactions have identical snapshots. The actual
// position of the extra insert distinguishes the order that lost a row.
function joinStates(
  { kind, seed, transactions }: ValueJoin,
  expected: Expected,
) {
  const states = new Set<string>()
  let previous = expected.start
  for (const [index, { rows }] of expected.transactions.entries()) {
    for (const { aId, bId, aValue } of previous) {
      if (aId === null || bId === null) continue
      const moved = rows.find(
        (row) => row.aId === aId && row.bId === bId && row.aValue !== aValue,
      )
      if (!moved) continue
      states.add(movingPair(kind))
      if (index !== 0 || seed.some((w) => w.source === `A` && w.key !== aId))
        continue
      const writes = transactions[index]!
      const insert = writes.findIndex(
        (w) => w.source === `A` && w.key !== aId && w.value === moved.aValue,
      )
      const left = writes.findIndex(
        (w) => w.source === `A` && w.key === aId && w.value === moved.aValue,
      )
      const right = writes.findIndex(
        (w) => w.source === `B` && w.key === bId && w.value === moved.aValue,
      )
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
      const survivors = rows.filter(
        (row) =>
          row[peer] === null &&
          previous.some(
            (old) => old[id] === row[id] && old[group] === row[group],
          ),
      )
      if (
        survivors.length === 2 &&
        survivors.filter((row) =>
          previous.some(
            (old) => old[id] === row[id] && old[payload] !== row[payload],
          ),
        ).length === 1
      )
        states.add(lostSiblingMatch(kind, side))
    }
    previous = rows
  }
  return [...states]
}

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
    states: [
      ...joinKinds.flatMap((kind) => [
        movingPair(kind),
        moveOrder(kind, true),
        moveOrder(kind, false),
      ]),
      ...siblingCases.map(([kind, side]) => lostSiblingMatch(kind, side)),
    ],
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
    constructed: [
      ...joinKinds.flatMap((kind) =>
        [true, false].map((first) => ({
          name: moveOrder(kind, first),
          enters: [movingPair(kind), moveOrder(kind, first)],
          build: (generated: ValueJoin) =>
            withMovingPair(generated, kind, first),
        })),
      ),
      ...siblingCases.map(([kind, side]) => ({
        name: lostSiblingMatch(kind, side),
        enters: [lostSiblingMatch(kind, side)],
        build: (generated: ValueJoin) =>
          withLostSiblingMatch(generated, kind, side),
      })),
    ],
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
          const effect = reading.effect
          const updates = effect.updates.map(({ value }) => ({
            value,
            previousValue: value,
          }))
          return {
            ...entry,
            value: { ...reading, effect: { ...effect, updates } },
          }
        }),
    },
  ],
})
