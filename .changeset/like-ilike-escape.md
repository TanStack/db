---
'@tanstack/db': patch
'@tanstack/db-sqlite-persistence-core': patch
'@tanstack/powersync-db-collection': patch
'@tanstack/supabase-db-collection': patch
---

`like` and `ilike` now treat a backslash as PostgreSQL's default `LIKE` escape, so `\%`, `\_`, and `\\` match a literal `%`, `_`, or `\`. SQLite pushdown emits `ESCAPE '\'` and keeps a trailing backslash literal, including in persisted index SQL. Supabase no longer doubles backslashes in `LIKE`/`ILIKE` filters, and closes a pattern that ends in an odd backslash run so PostgreSQL can read that backslash as a literal.
