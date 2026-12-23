---
'@tanstack/db': patch
'@tanstack/db-ivm': patch
---

Reduce per-row work for projections, joins, expression evaluation, comparisons, and key serialization. Keep the same public key for a joined row when different parent contexts include it.
