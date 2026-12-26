---
'@tanstack/db': patch
---

Make `BTreeIndex` updates cheaper. An update that leaves the indexed value unchanged now returns at once, and one that changes it no longer looks up its new value group twice.
