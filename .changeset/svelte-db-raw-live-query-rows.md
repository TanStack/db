---
'@tanstack/svelte-db': patch
---

Store `useLiveQuery` ordered rows in `$state.raw` instead of deep `$state` so `query.data` and nested row fields stay unproxied, preserve reference identity with `query.state`, and support `structuredClone`.
