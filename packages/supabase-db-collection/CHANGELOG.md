# @tanstack/supabase-db-collection

## 1.0.0-rc.1.4

### Patch Changes

- Make `min`, `max`, `sum`, and `avg` follow SQL. They skip `null` and `undefined`, and a group with no other value gives `undefined`. Before, a `null` counted as `0`: `min(null, 2)` was `0`, `avg(null, 2)` was `1`, and a `sum` of only `null` values was `0`. Over a field that can be `null` or `undefined`, or a left-joined field, their result types now include `undefined`: `sum(row.maybeAmount)` is `number | undefined`, and `min(row.label)` over `string | null` is `string | undefined`. `min` and `max` now compare values in the sorting order, with strings in UTF-16 code-unit order, and return one of the group's values when it holds one. Before, they compared with `<`: `max(true, 0.5, 'a')` was `1`, numeric text sorted as a number, and a result with `NaN` or text depended on the order in which rows arrived. Supabase's `experimental_queryOnce` gives the same `sum` and `avg` on its server path. ([#2571](https://github.com/TanStack/db/pull/2571))

- Updated dependencies [[`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`a422810`](https://github.com/TanStack/db/commit/a422810215c72d841ae3bca0eb7d289879597d6a), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`3d1dc8f`](https://github.com/TanStack/db/commit/3d1dc8f1999ce341d6c5d84d9e51d9bd4bb91b02), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043)]:
  - @tanstack/db@1.0.0-rc.1.11
  - @tanstack/query-db-collection@1.5.6

## 1.0.0-rc.1.3

### Patch Changes

- Publish the Supabase collection package after renewing its trusted publisher configuration. ([#2589](https://github.com/TanStack/db/pull/2589))

- Updated dependencies [[`876fb87`](https://github.com/TanStack/db/commit/876fb877218291c0d6bacee648cde30db8971255), [`32f9278`](https://github.com/TanStack/db/commit/32f927878577ddcd33773a50c20d067611386a52), [`afa53c0`](https://github.com/TanStack/db/commit/afa53c04a56479900040b12606a0466f19483e21)]:
  - @tanstack/db@1.0.0-rc.1.10
  - @tanstack/query-db-collection@1.5.5

## 1.0.0-rc.1.2

### Patch Changes

- Updated dependencies [[`3249a92`](https://github.com/TanStack/db/commit/3249a92ae9d3bba30891c8f1ab4a83892645e1c2), [`30ba93c`](https://github.com/TanStack/db/commit/30ba93c087e65a306d4b191ad398287947c859a4), [`0b53950`](https://github.com/TanStack/db/commit/0b539501be38762c895345d11dafe6af41b170dc)]:
  - @tanstack/db@1.0.0-rc.1.9
  - @tanstack/query-db-collection@1.5.5

## 1.0.0-rc.1.1

### Patch Changes

- Reduce cold-load work for ordered queries by batching TopK updates and reusing sort keys. Preserve fractional indices for surviving rows and keep small window moves proportional to the ranks that change. ([#2501](https://github.com/TanStack/db/pull/2501))

  Keep keyed ordered rows intact across mixed-value deletions and later batches, and break equal-time Date ties by row key.

  Convert `limit` and `offset` counts as PostgreSQL converts numeric values to bigint, in queries and in `setWindow`: decimal halves round away from zero, a `null` limit is unlimited and a `null` offset is zero. A count that rounds below zero, `NaN`, an infinity or a count of `2 ** 63` or more now throws a `RangeError`, so `.limit(Infinity)` throws. Use `.limit(null)` for no limit. Keep the Supabase adapter compatible with nullable core window counts.

  A `setWindow` call that rejects because a source's truncate replay failed no longer changes the window state: a later partial `setWindow` keeps inheriting omitted bounds from the last settled window.

- Updated dependencies [[`191f411`](https://github.com/TanStack/db/commit/191f411cd194150fccaf32779989a2281fd02fe6)]:
  - @tanstack/db@1.0.0-rc.1.8
  - @tanstack/query-db-collection@1.5.4

## 1.0.0-rc.1

### Minor Changes

- Add `@tanstack/supabase-db-collection`, a collection that syncs TanStack DB with Supabase through PostgREST queries, optimistic mutations, and Realtime subscriptions. It replaces `@supabase-labs/tanstack-db@0.1.0` ([supabase/tanstack-db@3503c451](https://github.com/supabase/tanstack-db/commit/3503c451b2f2550ab4069067673881f39342b588)). ([#2507](https://github.com/TanStack/db/pull/2507))

  Compared with that package, it adds a `syncMode` option (`'on-demand'` by default, or `'eager'` to load the whole table), `parse` and `serialize` column conversions, a `defaultStringCollation` option, and materialization from a `DbClient`. Composite collection keys are now JSON arrays. `queryOnce` is now `experimental_queryOnce`, which runs only `count`, `sum`, and `avg` of plain columns on the server and always resolves to TanStack DB's `queryOnce` result.

### Patch Changes

- Updated dependencies [[`caa134a`](https://github.com/TanStack/db/commit/caa134ab43aa9d0f39180654af4522bc1ee1233e), [`c54b6f3`](https://github.com/TanStack/db/commit/c54b6f30ba7af9b146cdbcc7797ffc7035124629), [`bc9de77`](https://github.com/TanStack/db/commit/bc9de77d60d3602f02dc5c1ace0520ab7784cd26), [`777ead8`](https://github.com/TanStack/db/commit/777ead8611e3329af54a4c451122e91344796e1e)]:
  - @tanstack/db@1.0.0-rc.1.7
  - @tanstack/query-db-collection@1.5.4
