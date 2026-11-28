---
'@tanstack/db-ivm': patch
---

Avoid structural hashing on small `Index` buckets by comparing values with `equalHashValues` before promoting to a hashed map, eliminating redundant hashing of large rows during incremental join updates.
