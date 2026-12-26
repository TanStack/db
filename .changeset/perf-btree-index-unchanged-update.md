---
'@tanstack/db': patch
---

Make `BTreeIndex` updates cheaper. An update that leaves the indexed value unchanged returns at once, and other updates look up fewer value groups.
