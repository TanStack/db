---
'@tanstack/db': patch
---

Add an optional `boundary` field to `CursorExpressions`. It is the value of the leading order term that the cursor continues from, and core builds `whereFrom` and `whereCurrent` from it. Core sets it on every cursor that it sends to `loadSubset`. An adapter that orders rows with core's comparator can select the boundary's tie and the rows after it with that comparator. Adapters that translate the predicates to a query language can ignore it.

A `currentStateAsChanges` snapshot now throws `CollectionChangedDuringSnapshotError` when its comparator deletes a row that the snapshot returns. Before, the snapshot returned that key with an `undefined` value. A comparator must not change the Collection that it orders. A comparator that inserts or updates a row is not detected.

`getLoadSubsetDemandKey` now includes the cursor's `boundary`. Two cursors with the same predicates and different boundaries get different keys, and a cursor without a boundary differs from one whose boundary is `undefined`. Each key of a cursor request that core sends changes once, so persisted demand coverage and query caches keyed by a demand key miss once for cursor pages and read those rows again.
