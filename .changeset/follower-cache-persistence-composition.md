---
'@tanstack/db': patch
'@tanstack/db-sqlite-persistence-core': patch
'@tanstack/browser-db-sqlite-persistence': patch
'@tanstack/electric-db-collection': patch
---

Keep raw Collection subscribers current during truncate replay and settle subset loads only after their rows are visible. Fix follower recovery after cache rotation and atomically reload retained subsets with their source progress, preserving coherent results across delayed peer notices and optimistic writes. Admit overlapping HTTP-only Electric deliveries using certified shared SQLite state while preserving SSE-enabled fallback behavior, and retry eligible OPFS lock failures during leadership handoff.
