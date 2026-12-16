# Issue #2602: a throwing change subscriber is reported uncaught

This is the first evaluation of the throwing-subscriber change. The parent
revision is `27bb252f9` (`origin/main`); the commit that first adds this
report is the evaluated revision. Historical reports retain their own claims
and limits.

## Law, authority and limits

A change subscriber only listens, so like a DOM `EventTarget` listener its
throw changes nothing for anyone else (maintainer decision, issue #2602):
every other subscriber still receives each batch the publication model
predicts, the writer's sync `commit()`, `reload()`, and the Collection status
are unaffected, and each throw is reported uncaught exactly once. This
replaces the retired contract in which `commit()` rejected with the first
listener error after the publication graph drained.

Limit of the whole account: the law covers change subscribers and layout
listeners of a Collection's publication, and pooled partition listeners.
Ready callbacks (`onFirstReady`) still rethrow from `markReady`, and the
source-loader and release paths that run through `runAllCallbacks` keep
their own contracts. Framework schedules are not established; the core
receiving paths are controlled.

## Experiment

- Plain Collection, writer path: the `subscription-lifecycle.throwing-subscriber`
  campaign attaches one throwing direct subscriber before the recording
  subscriber of the driven Collection, across the exact thrown value
  (`Error` or falsy) and a `where` filter, and compares the recording
  subscriber's batches, the writer's normal commits, and one uncaught
  report per throwing call. Declared state `throwing-subscriber-batch` is
  entered by a constructed source-write history in every campaign.
- Layout-only channel and reload: the fixed histories of
  `subscription-lifecycle.throwing-subscriber-fixed` recreate the retired
  frozen-membership layout test (a throwing layout listener during a
  layout-only batch, with a graph job the batch schedules) and drive a live
  query with a throwing change subscriber across a source reload, where a
  reference live-query Collection predicts the healthy subscriber's batches
  and the unchanged statuses.
- Pooled delivery: every mounted view of the pooled live-query oracle
  carries a throwing app change subscriber attached before its observers;
  the observers' comparisons are the other subscribers.
- Pooled reload reconciliation (#2591's held views): the pooled failure
  oracle carries the same throwing change subscriber on every view; a held
  view's own reload delivers the reconciled rows to its subscribers in one
  loop. RED on the merged tree: the reload rejected with the listener
  error. GREEN after the fix: each subscriber gets its own call, each
  throw is reported uncaught once, and the rethrow mutant (the loop
  without per-subscriber catches) fails it at the `production error`
  checkpoint.
- Receiving oracles that modeled the retired rethrow were updated to the
  new law in the same change: the offline disposal-handoff oracle (the
  processing promise settles normally; the driver counts the uncaught
  report instead of the barrier's rejection), the transaction-ownership
  oracle (a direct write or rollback a subscriber interrupts still
  completes; a settling call never reports a subscriber error; every throw
  is compared against one uncaught report), the change-event history
  oracle (the local-only direct write returns normally, its transaction
  settles, and the throw is reported uncaught exactly once), the
  live-query-observer history oracle (a throwing listener reaction leaves
  the publish call returning normally with the throw reported uncaught),
  and the query-db refetch ordered-prefix driver (the failed page
  application now applies its rows; the report is captured).

## Evidence

All commands run from `packages/db` with `--coverage.enabled=false`, on the
parent revision (`27bb252f9`, RED) and on this change (GREEN).

- RED, parent revision: `npx vitest run
  tests/collection-subscription-lifecycle-publication-oracle.property.test.ts`
  failed 10 tests, all in the new properties, each with `Error: throwing
  change subscriber failed` reaching the writer; the 162 pre-existing
  properties passed. `npx vitest run tests/query/pooled-live-query-oracle.property.test.ts`
  failed 17 of 23 tests with `Error: app change listener threw` reaching the
  writer across both campaigns, both constructed histories, and the fixed
  named histories. A scratch probe (not committed) reproduced the issue's
  table: the plain writer's call threw the listener error after the healthy
  subscriber ran; the pooled healthy subscriber received nothing; a source
  reload resolved with the source and live query both `crashed` while the
  healthy subscriber received the rows.
- GREEN, this change: both files pass
  (172/172 and 23/23). The pooled reach census prints
  `throwing-change-listener-batch: 5` for each constructed unit in each
  campaign, and 13-19 of 80 generated histories. Five consecutive runs of
  each file stayed green.
- Mutants, each applied alone to this change:
  1. Delivery stops at the throw (`runAllCallbacksUncaught` returns after
     reporting): killed at `lifecycle publication comparison at 1157`; the
     healthy subscriber observed no batch.
  2. Swallow silently (no uncaught report): killed at
     `throwing subscriber reported uncaught` (expected length 1, got 0).
  3. Pooled delivery stops at the throw (the original defect): killed at
     `after step 0 (sync), peer 0 rows` (observed `[]` where the reference
     held its rows).
  4. Pooled swallow (continue without reporting): killed at
     `throwing change listener reports` (expected 1, got 0).
- Production weight: `pnpm size:compare` reports `@tanstack/db` at
  -42 raw and -179 brotli bytes against the merge-base; the typical app
  scenario shrank by 152 raw bytes.

## Removed tests

The unit tests that asserted the retired rethrow contract were removed
(`packages/db/tests/query/scheduler.test.ts`,
`collection-lifecycle.test.ts`, `collection-sync-reentrancy.test.ts`,
`live-query-observer.test.ts`, `optimistic-transaction.test.ts`,
`transactions.test.ts`, `collection.test.ts`,
`local-only-direct-write.test.ts`, `local-storage-peer-history.test.ts`,
`query/bucket-facade-rollback.test.ts`, and the query-db
`ownership-lifecycle.test.ts`): the writer's commit rejecting with a
listener error, the deferred rethrow of the first listener failure past
the graph, the frozen layout-listener membership (recreated as the fixed
history above), the truncate receipt rethrow, the observer
peer-publication rethrow, the restoration AggregateError, the parked-echo
commit rejection, the rollback recompute rethrow, the direct-write
rethrow, the post-Storage-acceptance throw, and the facade rethrow.
Their surviving delivery semantics are carried by the oracles: other
subscribers still receive, queued graph work still flushes, every
applied receipt still settles, and durable receipts survive a throwing
subscriber.

## Limits of the evidence

- The generated campaign crosses one throwing direct subscriber of a plain
  Collection, unfiltered or filtered to key `a`. Several throwing
  subscribers of one Collection, and a throwing subscriber of a plain
  (non-pooled) live query in the generated grammar, are not crossed; the
  reload fixed history covers one live-query shape.
- The pooled throwing listener covers group delivery while the view's
  observers are mounted. A throwing listener during a view's bootstrap
  snapshot rethrow remains owned by the gc oracle's callback-boundary
  grammar.
- Real-provider and framework receiving paths are not exercised; the core
  controlled paths do not establish their schedules.
