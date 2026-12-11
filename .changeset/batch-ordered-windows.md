---
'@tanstack/db-ivm': patch
'@tanstack/db': patch
'@tanstack/supabase-db-collection': patch
---

Reduce cold-load work for ordered queries by batching TopK updates and reusing sort keys. Preserve fractional indices for surviving rows and keep small window moves proportional to the ranks that change.

Keep keyed ordered rows intact across mixed-value deletions and later batches, and break equal-time Date ties by row key.

Convert `limit` and `offset` counts as PostgreSQL converts numeric values to bigint, in queries and in `setWindow`: decimal halves round away from zero, a `null` limit is unlimited and a `null` offset is zero. A count that rounds below zero, `NaN`, an infinity or a count of `2 ** 63` or more now throws a `RangeError`, so `.limit(Infinity)` throws. Use `.limit(null)` for no limit. Keep the Supabase adapter compatible with nullable core window counts.

A `setWindow` call that rejects because a source's truncate replay failed no longer changes the window state: a later partial `setWindow` keeps inheriting omitted bounds from the last settled window.
