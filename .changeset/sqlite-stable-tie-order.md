---
'@tanstack/db-sqlite-persistence-core': patch
---

A SQLite subset read with an `orderBy` now returns rows that every clause ties in storage-key order, so offset pages and cursor pages neither repeat nor skip a tied row. Two plain objects now tie on a clause: the next clause or the key orders them. Before, they came back in the order of their runtime identity, which each read assigns anew, so two reads with different filters could return them in different orders.
