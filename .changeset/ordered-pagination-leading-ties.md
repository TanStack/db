---
'@tanstack/db': patch
'@tanstack/query-db-collection': patch
'@tanstack/convex-db-collection': patch
---

Fix ordered on-demand pagination when the first sort column has ties.

- Ordered live queries now acquire the complete leading-value tie before they continue. The next request's offset counts every source row through the settled boundary, also when a joined filter or a tie makes that prefix longer than the window.
- A successful prefix retires the settled prefixes it covers: those with a smaller or equal limit from the same ordered source.
- A change to a later sort column no longer starts a broader acquisition when the settled tie already proves the window.
- Index range optimization requires the index to support each bound operation of a compound range and reads only the tightest bounds. A range comparison with a `null` or `undefined` operand selects no index candidates, which matches query evaluation.
- Reverse-direction index reads with nulls last no longer gather the whole nullish group when the page ends before it.
- Query collections report `invalidateLoadedSubsets()` once the refetch writes are accepted, compare page ends on every sort column, and repair when an empty page gains rows.
- On-demand Convex collections apply a change to a loaded range at once, also while a request still waits for a later page. A successful mutation handler no longer settles before its own delete or update is visible.
