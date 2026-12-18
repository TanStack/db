---
'@tanstack/trailbase-db-collection': patch
---

An on-demand load now pushes its limit, offset and cursor to TrailBase only when the filter and order it sends are exactly the query's. A filter the adapter cannot translate (such as `and`, `or`, `not`, `inArray` or `like`), a range comparison or order on a column with a `serialize` conversion (such as a bigint stored as text), a `locale` string sort, or a null placement other than SQLite's (first ascending, last descending) now reads every row the sent filter selects, and the live query cuts the window. Before, such a load fetched the first rows of the wrong set or order, so a limited query could miss rows.

A filter or order on a column that the collection converts with `parse` alone, without a `serialize`, is no longer sent as is: the backend compares the stored form, which can differ from the collection's value. A comparison on a JSON member, such as `eq(user.metadata.score, 50)`, is no longer sent as a comparison on the whole JSON column, which selected no row; the load sends `isNotNull(metadata)` instead, without a limit. An order term is exact only with `stringSort: 'lexical'`.
