---
'@tanstack/db-sqlite-persistence-core': patch
---

Order SQLite subset reads the same way a live query orders rows in memory. `loadSubset` with `orderBy` now sorts with core's comparator, so a column that mixes kinds pages in the same order as in memory: a Date orders as its timestamp among numbers, NaN follows Infinity, arrays and plain objects come before strings, and a descending order keeps nulls where `nulls` puts them. Before, a Date came after every number, NaN tied with numbers, strings came before objects, and a descending order with `nulls: 'first'` put nulls last. Rows that every clause ties now come back in storage-key order, so offset and cursor pages neither repeat nor skip a tied row, and two plain objects now tie on a clause (before, they came back in an order that each read assigned anew). The SQL `ORDER BY` still uses the persisted expression indexes; the in-memory order decides the result.
