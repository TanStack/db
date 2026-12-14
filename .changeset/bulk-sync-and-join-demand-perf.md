---
'@tanstack/db': patch
---

Speed up bulk sync hydration and join batch updates by skipping unchanged lazy join-demand recomputation, performing single-pass BTree index insertions, and avoiding unnecessary allocations and scans during initial sync commits and primitive comparisons.
