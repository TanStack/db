---
'@tanstack/db': patch
---

Eliminate query scaling cliffs, index inversions, and a `SubsetDemand.replaces` retention leak in `@tanstack/db`:

- Clear `demand.replaces` and prune released demands in `CollectionSubscription.releaseDemands()` so retired demands and their `AbortSignal` instances are not retained.
- Update eager non-deferred join demand incrementally in `O(|delta|)` with canonical key ref-counting instead of re-reading all demanded keys on every batch.
- Optimize selective indexed `eq`/`inArray` filters paired with an indexed `orderBy` + `limit` in `currentStateAsChanges`, with `ReverseIndex[readExactBucket]` zero-copy rejection and exact tie-order parity.
- Skip redundant local prefix repairs on eager ordered live queries when an update keeps both old and new leading sort values strictly before the settled prefix boundary, and skip smaller-count repeats and eager prefix-count scans in `OrderedSourceLoader`.
