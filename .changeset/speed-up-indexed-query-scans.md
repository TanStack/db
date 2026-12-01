---
'@tanstack/db': patch
---

Speed up indexed query filters and ordered collection snapshots. Reuse B-tree equality buckets during intersections and cache ordering values during a scan.
