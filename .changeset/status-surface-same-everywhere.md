---
'@tanstack/vue-db': minor
'@tanstack/solid-db': minor
'@tanstack/svelte-db': minor
'@tanstack/angular-db': minor
'@tanstack/db': patch
---

**Breaking (1.0):** `useLiveQuery` and `injectLiveQuery` now give the same status result as the React and Preact hooks, read from core's live-query observer:

- An `isEnabled` field: `false` for a disabled query, `true` otherwise. Vue's `useLiveInfiniteQuery` has it too.
- A disabled query's `data`, `state` and `collection` are `undefined`, as the live-queries guide says. Before, Vue, Solid, Svelte and Angular returned `[]`, an empty Map and `null`, so code that reads `data.length` on a query that can be disabled must now handle `undefined`.
- Every read shows the binding's current status and rows. In Vue and Svelte, a read right after a reactive input changes no longer mixes the old query's status and rows with the new Collection. In Svelte and Angular, a read before the first effect no longer keeps an old status after the source changes.
- Solid: `data` throws to the nearest `<ErrorBoundary>` only for a query that never became ready (a failed first load, or a crash before readiness). After a query showed rows, a later failure keeps them readable, and `isCrashed`, `isLoadingError` and `health` report it. Cleaning up a supplied Collection while it is still loading shows `cleaned-up`; before, the binding showed `error` and reading `data` threw "Collection preload was abandoned during cleanup".

- Vue: a read right after an input change also shows a source change made before Vue flushes; a read after a rejected query callback shows the last result instead of throwing a `TypeError`, and a callback that throws `undefined` is reported as `undefined`; and a read after the component unmounts shows its last result, `collection` included, and builds nothing for a later input. Angular, Solid and Svelte keep `collection` with the last result after unmount too, and Angular builds nothing after its injector is destroyed.
- Solid: a query whose Collection becomes ready and crashes inside one `batch` keeps its rows readable.

In `@tanstack/db`, a pooled live query created after its source failed its first load or crashed now shows that status with no rows, as an unpooled live query does. Before, it showed the rows the source still held. A `reload()` of its Collection loads it again, as it does an unpooled live query. A pooled live query whose source fails its first load keeps the rows it showed and takes no later write, as an unpooled one does.
