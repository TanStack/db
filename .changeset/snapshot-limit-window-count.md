---
'@tanstack/db': patch
---

The `limit` of an ordered `currentStateAsChanges` snapshot is now a PostgreSQL window count, as for `query.limit()`. A fraction rounds to the nearest integer with halves away from zero, so `limit: 2.5` returns three rows. A limit that rounds below zero (`-1`, `-0.5`), `NaN`, an infinity, or `2 ** 63` or more throws `RangeError("Invalid window count")` before any row is read. Before, an unindexed snapshot returned no row for any limit below one and every row for `Infinity`, and an index returned two rows for `limit: 1.25`.
