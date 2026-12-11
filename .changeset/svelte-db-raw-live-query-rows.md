---
'@tanstack/svelte-db': patch
---

Improve `useLiveQuery` performance for full-result reads by avoiding deep Svelte
reactive storage for its replaced result array. Results continue to update
reactive consumers after Collection writes.

Treat query result rows as read-only. Direct edits to `query.data` fields can now
modify borrowed Collection values without a transaction or notification. Keep
form drafts in component state and save changes through `collection.update`.
