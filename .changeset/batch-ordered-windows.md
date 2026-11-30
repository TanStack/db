---
'@tanstack/db-ivm': patch
---

Reduce cold-load work for ordered queries by batching TopK updates and reusing sort keys. Preserve fractional indices for surviving rows and keep small window moves proportional to the ranks that change.
