---
'@tanstack/db': patch
---

A `currentStateAsChanges` snapshot with a WHERE and no order now throws the error of a failed index read. Before, it logged "Error processing where clause, falling back to full scan" and returned the rows of a full scan, which hid a custom index that throws from `matchesField`, `lookup` or `rangeQuery`. A WHERE expression that cannot compile throws the same error as before, without that warning in front of it.
