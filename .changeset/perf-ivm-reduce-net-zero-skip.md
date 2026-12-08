---
'@tanstack/db-ivm': patch
---

Skip reducer execution in `ReduceOperator` when a key's batch entries cancel to exact net zero, and enable exact structural single-output comparison (`structuralOutput: true`) in `groupBy` so aggregate-invariant updates do not emit redundant `-1`/`+1` retractions and insertions downstream. Exact comparison preserves `-0` vs `0`, prototype identity, `Date` instance identity, and recursive own symbols (including non-enumerable symbols), even under `prefixIdentity: true`.
