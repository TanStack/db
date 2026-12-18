---
'@tanstack/db': patch
---

`inArray` now follows SQL's `= ANY`, as the live-query guide's comparison semantics promise. An empty list is FALSE even for a `null` value, so `not(inArray(field, []))` now selects rows whose field is `null`. When no item equals the value and the list holds a `null` or `undefined` item, the result is UNKNOWN rather than FALSE, so `not(inArray(field, [1, null]))` no longer selects the rows whose field is not 1. Local evaluation now agrees with SQL backends that receive the same filter.
