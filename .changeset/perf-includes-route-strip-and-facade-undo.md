---
'@tanstack/db': patch
---

Strip `INCLUDES_ROUTING` once in `exposeRouting`, skip cloning inline-only include subtrees in `compileValueResolver`, pass routed child envelopes without cloning rows, cache `activeDemandKeys` in `includes-compiler`, and replace full-map facade snapshots with an `O(changed)` undo log in `BucketFacadeAdapter`.
