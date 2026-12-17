---
'@tanstack/supabase-db-collection': patch
---

Server filters now follow SQL for `inArray`, as the core does. A negated empty `inArray` selects every row, null values included; before, the adapter sent `not.is.null` and dropped those rows. A negated `inArray` whose list holds `null` selects no row in SQL, so the adapter no longer sends it as PostgREST's `not.in`, which drops the null and would select the non-matches: such a filter runs in the collection, and `queryOnce` aggregates over it count the right rows. The cursor of a window ordered with nulls last (`or(isNull(column), isUndefined(column))`) now reaches the server, because a table column is never undefined; before, the whole cursor stayed in the collection and the page read rows it did not need.
