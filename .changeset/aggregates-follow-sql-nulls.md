---
'@tanstack/db': patch
'@tanstack/supabase-db-collection': patch
---

Make `min`, `max`, `sum`, and `avg` follow SQL. They skip `null` and `undefined`, and a group with no other value gives `undefined`. Before, a `null` counted as `0`: `min(null, 2)` was `0`, `avg(null, 2)` was `1`, and a `sum` of only `null` values was `0`. `min` and `max` now compare values in the sorting order, with strings in code-unit order, and always return one of the group's values. Before, they compared with `<`: `max(true, 0.5, 'a')` was `1`, numeric text sorted as a number, and a result with `NaN` or text depended on the order in which rows arrived. Supabase's `experimental_queryOnce` gives the same `sum` and `avg` on its server path.
