---
'@tanstack/db': patch
---

Run a live-query Collection's initial graph synchronously inside `syncFn()` so a subscriber created inside an active transaction's `mutate()` callback observes the pre-write rows before the transaction's update batch, matching `createEffect()`.
