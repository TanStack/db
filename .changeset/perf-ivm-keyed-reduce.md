---
'@tanstack/db': patch
'@tanstack/db-ivm': patch
---

Add `KeyedReduceOperator` (`keyedReduce`) to `@tanstack/db-ivm` for single-output reductions partitioned by `(key, slotKey)`, eliminating `#indexOut` hashing and intermediate `ValueMap`/`PrefixMap` allocations in `canonicalizeByPublicKey` and inline include `bucketValues`.
