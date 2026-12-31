---
'@tanstack/db': patch
---

Make scalar functions follow SQL null propagation. `add`, `subtract`, `multiply`, `divide`, and `concat` now return `null` when an argument is `null` or `undefined`, and `length` returns the missing value itself, instead of reading it as `0` or `''`: `add(null, 1)` was `1`, `concat(null, '!')` was `'!'`, and `length(null)` was `0`. This matches comparisons and aggregates. Over a field that can be `null` or `undefined`, their result types now include `null`. Use `coalesce` when a missing value should count as `0` or `''`.
