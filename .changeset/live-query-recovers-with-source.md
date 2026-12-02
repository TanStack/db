---
'@tanstack/db': patch
---

A live query whose first load failed because a source's first load failed now recovers when its sources do, as the error model's rule R9 states. Once the source's `reload()` succeeds and no source still shows an error (status `error`, or an `error` in its `health`), the query reloads itself and becomes `ready` when its data has loaded. Previously only the live query that called `reload()` recovered, and none did when `reload()` was called on the source. Every other live query over that source stayed in `error` with no rows until it was reloaded itself. So a Retry button that calls `collection.reload()` now also recovers the other components that read the same source, nested live queries included. A live query whose first load failed only through its own request for data still waits for its own `reload()`.
