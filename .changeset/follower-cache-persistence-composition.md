---
'@tanstack/db': patch
'@tanstack/db-sqlite-persistence-core': patch
'@tanstack/browser-db-sqlite-persistence': patch
'@tanstack/electron-db-sqlite-persistence': patch
'@tanstack/electric-db-collection': patch
---

Keep raw Collection subscribers current during truncate replay and settle subset loads only after their rows are visible. Fix follower recovery after cache rotation and atomically reload retained subsets with their source progress, preserving coherent results across delayed peer notices and optimistic writes. Admit overlapping HTTP-only Electric deliveries using certified shared SQLite state while preserving SSE-enabled fallback behavior, and retry eligible OPFS lock failures during leadership handoff.

Persisted SQLite Collections also:

- drop a row-metadata set that lands where its row is missing, instead of keeping metadata for an absent row;
- apply a late peer notice for a row that a covering read did not already show;
- reject a write from a Collection whose schema a newer factory resolution replaced, including optimistic local mutations;
- keep an abandoned guarded source delivery out of the Collection;
- stop treating a partial write that merged a hydration seed as continuous source progress;
- stop a disposed tab from reserving a writer term;
- show an already-applied reconciliation without rereading its rows, including in an Electron renderer.
