---
'@tanstack/db': patch
'@tanstack/db-ivm': patch
'@tanstack/query-db-collection': patch
---

Eliminate scaling cliffs, index inversions, and retention leaks across `@tanstack/db`, `@tanstack/db-ivm`, and `@tanstack/query-db-collection`:

- Clear `demand.replaces` and prune released demands in `CollectionSubscription.releaseDemands()` so retired demands and their `AbortSignal` instances are not retained.
- Update eager non-deferred join demand incrementally in `O(|delta|)` with canonical key ref-counting instead of re-reading all demanded keys on every batch.
- Optimize selective indexed `eq`/`inArray` filters paired with an indexed `orderBy` + `limit` in `currentStateAsChanges`, with `ReverseIndex[readExactBucket]` zero-copy rejection and exact tie-order parity.
- Skip redundant local prefix repairs on eager ordered live queries when an update keeps both old and new leading sort values strictly before the settled prefix boundary, and skip smaller-count repeats and eager prefix-count scans in `OrderedSourceLoader`.
- Memoize proven-equal acyclic pairs in `deepEqualsInternal` (`@tanstack/db`) and depth-indexed shared-reference DAG subtrees in `structuralIdentity` (`@tanstack/db-ivm`) to keep shared-reference DAG work polynomial.
- Replace `O(B^2 + B*P)` optimistic mutation replay with an incremental `WeakMap`-indexed `Transaction` merge and `O(|delta|)` `applyOptimisticMutationsDelta` overlay.
- Pick the smallest bucket in `intersectSets`, borrow exact equality buckets in `or` unions, replace `BTreeIndex.takeInternal` root re-seeks with single-seek sequential `BTree.forEachFrom`, and flatten deep `and`/`or` chains iteratively without call-stack overflow.
- Upgrade `Scheduler` to `O(V + E)` Kahn topological flush with visited-set DAG dedup in `scheduleQueryGraphRun` (fixing `O(2^L)` stacked live-query diamonds and `O(J^2)` reverse-scheduled chains).
- Route primitive `eq(field, literal)` subscriptions in `CollectionChangesManager.publishEvents` in `O(1)` per change instead of `O(B * M)` broadcast, and eliminate `O(K^2)` observer scans in `@tanstack/query-db-collection` on-demand sync.
