---
'@tanstack/trailbase-db-collection': patch
---

An on-demand load now pushes its limit, offset and cursor to TrailBase only when the filter and order it sends are exactly the query's. A filter the adapter cannot translate (such as `and`, `or`, `not`, `inArray` or `like`), a range comparison or order on a column with a `serialize` conversion (such as a bigint stored as text), a `locale` string sort, or a null placement other than SQLite's (first ascending, last descending) now reads every row the sent filter selects, and the live query cuts the window. Before, such a load fetched the first rows of the wrong set or order, so a limited query could miss rows.
