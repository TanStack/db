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
 *                   // → each scheduled turn runs a live-query Collection's graph at most once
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
 * transaction still give one batch. Another set starts the joined reader on
 * each deferred path over a `DbClient`-built `inner`, the only path whose sync
 * start the client defers, with a source row before the transactions. The
 * driver measures that state: the client's binding deferred the sync start of
 * `inner`. The production driver reads each reader's batches, through
 * `subscribeChanges` with the initial state on the joined live-query Collection
 * and `onBatch` on an Effect over the same query, and its rows. The check
 * compares them with the model once the readers have started and when each
 * transaction's `tx.mutate()` call returns.
 *
 * Limits: one transaction that never commits (it rolls back at the end), so
 * the check runs after each history transaction's `mutate()` call and not
 * after a commit; ready local source Collections; one level of live-query
 * nesting; two keys; and a full join. The deferred paths follow the steps of
 * `DbClient.preloadLiveQuery()` through the public adapter API; they do not
 * call `preloadLiveQuery()`, whose Collection is not public. A dependency read inside an include, a
 * pooled live query, and a sync transaction outside an optimistic transaction
 * are outside this oracle. A transaction never deletes one source's key beside a
 * write that sets the same key on the other source. Decision by Kyle Mathews
 * (GitHub KyleAMathews), 2026-12-08: that pair hits a separate left and full
 * join defect, in which the joined row keeps the value from before the
 * transaction (#2530); it is fixed apart from this oracle, and
 * `live-query-dependency-publication-known-defects.test.ts` keeps it open until
 * then. Scheduling order and the number of scheduled turns are not judged: a
 * shared ancestor is scheduled once per path that reaches it, which #2534
 * tracks by the same decision.
 *
 * One work bound is judged. Decision by Kyle Mathews (GitHub KyleAMathews),
 * 2026-12-18: scheduling order and counts stay unjudged except a work bound: a
 * scheduled turn runs the graph at most once. The equal-output mutant that this
 * bound rejects runs a builder's graph twice in one turn: the second run finds
 * no pending input, so every reader still publishes the same rows in the same
 * batches. No public observation counts graph runs, so the driver wraps two
 * internal seams for the history: the transaction-scoped scheduler's
 * `schedule`, whose job's run function is one scheduled turn, and the
 * live-query builder's `maybeRunGraph`, whose calls are graph runs. A call
 * nested in another call of the same builder's, from a loader that writes
 * synchronously, returns without running the graph, so it is not counted. The
 * check reads the largest number of graph runs that one turn made, from the
 * readers' start to their cleanup, and owes at most one. A turn may run the
 * graph no time. An Effect's graph runs through its own pipeline, which the
 * recorder does not count, and the bound says nothing about graph runs outside
 * a scheduled turn, which production does not make.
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
  graphRunWorkLaw,
  historyArb,
  model,
  readerFirstStates,
  withReaderFirstOpening,
} from './live-query-dependency-publication-oracle.js'
import type {
  Expected,
  History,
} from './live-query-dependency-publication-oracle.js'

describe(`live-query dependency publication`, () => {
  oracleProperty<History, Expected>({
    id: `live-query-dependency.atomic-publication`,
    law: {
      statement: `After each optimistic transaction, a live-query Collection or Effect that reads another live-query Collection has published at most one change batch, exactly one when its rows changed, and its rows equal the full join of its source Collections' rows, however each live-query Collection was built. Each scheduled turn runs a live-query Collection's graph at most once.`,
      authority: `The scheduler's single-batch promise (#628), graph turn step 7 of src/query/live/ARCHITECTURE.md, the glossary's atomic publication, and the source-health law that a live-query Collection's behavior does not depend on how it was built. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-18: scheduling order and counts stay unjudged except a work bound: a scheduled turn runs the graph at most once.`,
      limits: `One optimistic transaction that never commits, checked after each transaction's mutate() call, over two ready local source Collections that may hold rows when readers start before the transactions, two keys, a full join through one level of live-query nesting (chain or diamond), the four public construction paths (a wrapper that builds a new sync object without the options' symbol keys is outside them, decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-10), and a reader started before the transactions or by the client's deferred start inside a transaction or a change publication; includes, pooled live queries, and sync transactions are outside it. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-08: no transaction deletes one source's key beside a write that sets it on the other source, a separate join defect that the known-defects witness keeps open. The work bound counts the graph runs of live-query Collections' builders in each scheduled turn; an Effect's graph runs and the number and order of scheduled turns are not judged.`,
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
      ],
      constructed: [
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
      {
        name: `a scheduled turn that runs a graph twice`,
        law: graphRunWorkLaw,
        difference: `the graph runs in one scheduled turn`,
        history: { constructed: `B before A in a diamond` },
        corrupt: (observations) =>
          observations.map((observation) =>
            observation.checkpoint === `graph runs`
              ? { ...observation, value: { mostGraphRunsInOneTurn: 2 } }
              : observation,
          ),
      },
    ],
  })
})
