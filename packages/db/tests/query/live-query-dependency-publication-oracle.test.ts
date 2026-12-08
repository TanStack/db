import { describe } from 'vitest'
import { oracleProperty } from '../oracle-property.js'
import {
  atomicPublicationLaw,
  check,
  constructions,
  driver,
  historyArb,
  maxTransactions,
  model,
  readerFirstOpening,
  readerFirstStates,
} from './live-query-dependency-publication-oracle.js'
import type {
  Expected,
  History,
} from './live-query-dependency-publication-oracle.js'

/*
This oracle owns the atomic publication of a live-query Collection, or an
Effect, that reads another live-query Collection: one optimistic transaction
that writes several of its source Collections publishes one change batch. It
owns the dependency lookup in `src/query/live/collection-registry.ts` and the
graph scheduling in `src/query/live/graph-scheduler.ts`.

```ts
tx.mutate(() => { B.insert({ id: 1 }); A.insert({ id: 1 }) })
// joined.subscribeChanges(cb) → cb runs once: insert { a: 1, b: 1 }
// createEffect({ query, onBatch }) → onBatch runs once: enter { a: 1, b: 1 }
// → the same, whether `inner` came from createLiveQueryCollection,
//   createCollection(liveQueryCollectionOptions(...)), the same options spread
//   with other utils, or DbClient.collection()
```

Why does the order of two writes in one transaction matter? `joined` full
joins `inner`, a live-query Collection over A, with B. The write to B queues
`joined`'s graph run first. The write to A queues `inner`'s run after it. If
`joined` ran in queue order, it would publish `{ a: null, b: 1 }`, and then
retract that row when `inner` published A's row: two batches, and a row that
no state of the sources ever held.

Two parts prevent it. The dependency lookup finds the graph builder behind
each source Collection that is a live-query Collection. The graph scheduler
queues that dependency's run before the reader's in the same transaction, and
runs the reader only after it. The lookup must find the builder however the
live-query Collection was built: `createLiveQueryCollection`,
`createCollection(liveQueryCollectionOptions(...))`,
`createCollection({ ...liveQueryCollectionOptions(...), utils })`, which
replaces the options' utils, and `DbClient.collection(collectionOptions(id, ()
=> liveQueryCollectionOptions(...)))` all build the same live query. Decision
by Kyle Mathews (GitHub KyleAMathews), 2026-12-08: the spread that replaces
utils is a supported path.

The law: for every history of optimistic transactions over A and B, after
each transaction a reader has published at most one change batch, exactly one
when the joined rows changed, and the rows rebuilt from its batches equal the
full join of A's and B's rows. The authority is the scheduler's single-batch
promise (#628: a transaction that touches several source Collections gives one
batch of changes from a live query), graph turn step 7 of
`src/query/live/ARCHITECTURE.md` (dependent live-query graphs run through the
transaction-scoped scheduler), the glossary's atomic publication, and the
source-health law that a live-query Collection's behavior does not depend on
how it was built. A reader that breaks the law shows its subscriber, or the
Effect's handler, a joined row with one side missing, then a retraction.

The model replays the writes over two maps and full joins them by id. The
history chooses the shape (`chain` joins `inner` with B; `diamond` joins
`inner` with a second live-query Collection over B), the path that built
each live-query Collection, and up to six transactions of up to four writes.
A write sets or deletes one of two keys; the driver turns it into an insert,
update, or delete from the history alone. The constructed histories open with
B's write before A's in a chain, once for each path that built `inner`. The
production driver reads each reader's batches, through `subscribeChanges` on
the joined live-query Collection and `onBatch` on an Effect over the same
query, and its rows. The check compares them with the model when
`tx.mutate()` returns.

Limits: one transaction that never commits (it rolls back at the end), local
source Collections that are ready and start empty, one level of live-query
nesting, two keys, and a full join. A dependency read inside an include, a
pooled live query, and a sync transaction outside an optimistic transaction
are outside this oracle. A transaction never deletes one source's key beside a
write that sets the same key on the other source. Decision by Kyle Mathews
(GitHub KyleAMathews), 2026-12-08: that pair hits a separate left and full
join defect, in which the joined row keeps the value from before the
transaction (#2530); it is fixed apart from this oracle, and
`live-query-dependency-publication-known-defects.test.ts` keeps it open until
then.
*/

describe(`live-query dependency publication`, () => {
  oracleProperty<History, Expected>({
    id: `live-query-dependency.atomic-publication`,
    law: {
      statement: `After each optimistic transaction, a live-query Collection or Effect that reads another live-query Collection has published at most one change batch, exactly one when its rows changed, and its rows equal the full join of its source Collections' rows, however each live-query Collection was built.`,
      authority: `The scheduler's single-batch promise (#628), graph turn step 7 of src/query/live/ARCHITECTURE.md, the glossary's atomic publication, and the source-health law that a live-query Collection's behavior does not depend on how it was built.`,
      limits: `One uncommitted optimistic transaction over two empty ready local source Collections, two keys, a full join through one level of live-query nesting (chain or diamond), and the four public construction paths; includes, pooled live queries, and sync transactions are outside it. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-08: no transaction deletes one source's key beside a write that sets it on the other source, a separate join defect that the known-defects witness keeps open.`,
    },
    owns: [
      `src/query/live/collection-registry.ts`,
      `src/query/live/graph-scheduler.ts`,
    ],
    histories: {
      arbitrary: historyArb,
      runs: 40,
      fixedSeeds: [2483],
      states: Object.values(readerFirstStates),
      constructed: constructions.map((inner) => ({
        name: `B before A in a chain, inner ${inner}`,
        enters: [readerFirstStates[inner]],
        build: (generated: History): History => ({
          ...generated,
          shape: `chain`,
          inner,
          transactions: [readerFirstOpening, ...generated.transactions].slice(
            0,
            maxTransactions,
          ),
        }),
      })),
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
