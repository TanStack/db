---
'@tanstack/query-db-collection': patch
---

Preserve physical fetch precedence when merging in-flight direct writes so earlier unowned direct writes are reconciled on refetch instead of retaining stale values.
