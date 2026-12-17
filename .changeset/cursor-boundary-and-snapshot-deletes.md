---
'@tanstack/db': patch
---

Add an optional `boundary` field to `CursorExpressions`. It is the value of the leading order term that the cursor continues from, and core builds `whereFrom` and `whereCurrent` from it. Core sets it on every cursor that it sends to `loadSubset`. An adapter that orders rows with core's comparator can select the boundary's tie and the rows after it with that comparator. Adapters that translate the predicates to a query language can ignore it.

A `currentStateAsChanges` snapshot now throws `CollectionChangedDuringSnapshotError` when its comparator deletes a row that the snapshot returns, and when a sync write removes a key from the synced order while the snapshot or an index build reads it. Before, the snapshot returned that key with an `undefined` value, or skipped the row after the removed key. A comparator must not change the Collection that it orders. An optimistic insert or update, or a sync insert, during the read is not detected.

`getLoadSubsetDemandKey` now includes the cursor's `boundary`. Two cursors with the same predicates and different boundaries get different keys, and a cursor without a boundary differs from one whose boundary is `undefined`. Each key of a cursor request that core sends changes once, so persisted demand coverage and query caches keyed by a demand key miss once for cursor pages and read those rows again.
