---
'@tanstack/vue-db': patch
'@tanstack/solid-db': patch
'@tanstack/svelte-db': patch
'@tanstack/angular-db': patch
---

`useLiveQuery` and `injectLiveQuery` now give the same status result as the React and Preact hooks, read from core's live-query observer:

- An `isEnabled` field: `false` for a disabled query, `true` otherwise.
- A disabled query's `data`, `state` and `collection` are `undefined`, as the live-queries guide says. Before, Vue, Solid, Svelte and Angular returned `[]`, an empty Map and `null`, so code that reads `data.length` on a query that can be disabled must now handle `undefined`.
- Angular: a read before the first effect, or right after the input changes, shows the current input's status and rows. Before, it showed `idle` with no rows, or the previous query's rows after disabling.
- Solid: cleaning up a supplied Collection while it is still loading shows `cleaned-up`. Before, the binding showed `error` and reading `data` threw "Collection preload was abandoned during cleanup".
