---
'@tanstack/db': patch
'@tanstack/db-sqlite-persistence-core': patch
---

Keep the last complete live-query window visible until its required includes apply, including across overlapping moves, retries, reloads, subqueries, and unions. Preserve replay error identity, retire obsolete work safely during callbacks, and publish the complete initial window before preload resolves.

Keep branch-specific includes through `UNION ALL`, apply `DISTINCT` separately for each parent, and preserve output Collection attribution. Accept fixed unordered `findOne` limits and create correlation indexes for empty-string field names.

A truncate now stops an older replay at once. When a loader starts a newer truncate during replay setup, the older attempt acquires and hands off no more leases. `.select(({ c }) => c)` returns the exact source row. A hydration seed no longer overrides a source write from the batch that is being applied. In SQLite persistence, a notice that names other keys after a full reload keeps the metadata of a hydration seed for a row that storage has read since that reload.
