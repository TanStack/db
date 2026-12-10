---
'@tanstack/db-sqlite-persistence-core': patch
---

Order SQLite subset reads by the core mixed-kind order. `loadSubset` with `orderBy` now sorts with the comparator that a live query uses, so a column that mixes kinds pages in the same order as in memory: a Date orders as its timestamp among numbers, NaN follows Infinity, arrays and plain objects come before strings, and a descending order keeps nulls where `nulls` puts them. Before, a Date came after every number, NaN tied with numbers, strings came before objects, and a descending order with `nulls: 'first'` put nulls last. The SQL `ORDER BY` still uses the persisted expression indexes; the in-memory order decides the result.
