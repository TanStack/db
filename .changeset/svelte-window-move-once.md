---
'@tanstack/svelte-db': patch
---

Keep an imperative `setWindow` change after a rejected `queryKey` read. With Svelte 5.60, recovery to the same client key replayed the earlier declarative window move, so the result returned to the old page.
