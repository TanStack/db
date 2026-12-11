---
'@tanstack/db': patch
---

A sync `write` whose row cannot be read (a partial update whose top-level field throws on a read) now throws without leaving the write in the open sync transaction. Before, the transaction kept the write: its `commit()` threw after some rows had changed without a change event, later optimistic rollbacks stopped reverting their rows, and an optimistic transaction that held the commit rejected with the source's error. The transaction's other writes still apply when it commits.
