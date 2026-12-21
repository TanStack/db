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
- show an already-applied reconciliation without rereading its rows, including in an Electron renderer;
- accept a row-metadata set on a row the tab has not loaded, and write it only to storage when no row in view takes it;
- keep a peer's write that the tab read from storage, instead of letting a later seed replace it;
- keep a held seed's metadata through a peer's reset when an open transaction re-inserts the same row;
- apply a peer's update-then-delete in a stopped tab when the notice arrives behind a reserved transaction;
- stop reacquiring every active subset after a gap that cannot be replayed.

A subset load that its caller or a truncate aborts no longer holds a subscription's readiness. Electric collections treat a complete `replica: full` row as establishing a key the Collection lacks, and clear an outage only when its up-to-date message applies.
