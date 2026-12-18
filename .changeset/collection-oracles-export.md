---
'@tanstack/db': minor
---

Add `@tanstack/db/collection-oracles`: the oracles that TanStack DB runs against its own collection adapters, for authors of other adapters to run against theirs. `predicatesOracle`, `paginationOracle`, `joinsOracle`, and `liveUpdatesOracle` each generate filter, window, join, or write histories, compute the expected rows from the captured fixture with an independent model, and compare them with the rows and change events of your collections. A row must carry exactly its table's fields plus the live-query virtual properties. `paginationRequestsOracle` also judges the subset requests your backend receives, through a `backendRequests` log in your configuration: each request with a limit must order by the query's whole order, and no request may select a row that the query's filters reject. Each takes an `owns` list of your adapter code, so the `oracle-gaps` report of `@tanstack/oracles` can show what the oracles leave unjudged. `generateSeedData` and `captureSeedData` build the fixture.

The entry needs `@tanstack/oracles` 0.0.7, `fast-check` 4, and Vitest 4.1 or later in your test setup; `@tanstack/db` does not depend on them. `@tanstack/db/collection-oracles/fixture` exports the fixture alone, for a harness in a browser, WebView or mobile app. See the "Testing Collection Adapters" guide.
