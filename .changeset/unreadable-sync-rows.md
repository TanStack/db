---
'@tanstack/db': patch
---

A row that a sync source cannot read is a bug in that source. The shared eager adapter conformance suite now checks that every row a Collection holds or publishes can be read in full. Core no longer recovers from such rows:

- A sync `write` whose row cannot be read (a partial update whose top-level field throws on a read) now throws without leaving the write in the open sync transaction. Before, the transaction kept the write: its `commit()` threw after some rows had changed without a change event, later optimistic rollbacks stopped reverting their rows, and an optimistic transaction that held the commit rejected with the source's error. The transaction's other writes still apply when it commits.
- `BTreeIndex` and `BasicIndex` no longer warn ("Failed to evaluate index expression for key … during removal", warning 216) and go on when a row they remove cannot be read. The read's error now propagates, and the Collection fails as it does for any other failed index update. Before, the index kept a stale entry for the removed key.
