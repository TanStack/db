---
'@tanstack/db-ivm': patch
'@tanstack/db': patch
'@tanstack/supabase-db-collection': patch
---

Reduce cold-load work for ordered queries by batching TopK updates and reusing sort keys. Preserve fractional indices for surviving rows and keep small window moves proportional to the ranks that change.

Keep keyed ordered rows intact across mixed-value deletions and later batches, and break equal-time Date ties by row key.

Apply PostgreSQL limit and offset conversion consistently, including unlimited null limits and zero null offsets. Keep the Supabase adapter compatible with nullable core window counts.

A `setWindow` call that rejects because a source's truncate replay failed no longer changes the window state: a later partial `setWindow` keeps inheriting omitted bounds from the last settled window.
