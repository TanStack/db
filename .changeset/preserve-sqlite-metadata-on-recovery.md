---
'@tanstack/db': patch
'@tanstack/db-sqlite-persistence-core': patch
---

Preserve SQLite Collection metadata during peer reloads and recovery from failed reads. Validate rows accepted during a sync hold even after their on-demand subscription retires.
