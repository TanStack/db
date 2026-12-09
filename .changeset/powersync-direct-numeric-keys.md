---
'@tanstack/powersync-direct-db-collection': patch
---

Support numeric collection keys. Set `numericIds: true` and have `parse` convert `id` to a number, for a backend with integer primary keys; the collection key is then the parsed number. Removals synced from PowerSync delete the numeric key, and mutation handlers receive it. TypeScript requires `numericIds` exactly when `parse` returns a number `id`.
