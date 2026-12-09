# @tanstack/supabase-db-collection

## 1.0.0-rc.1

### Minor Changes

- Add `@tanstack/supabase-db-collection`, a collection that syncs TanStack DB with Supabase through PostgREST queries, optimistic mutations, and Realtime subscriptions. It replaces `@supabase-labs/tanstack-db@0.1.0` ([supabase/tanstack-db@3503c451](https://github.com/supabase/tanstack-db/commit/3503c451b2f2550ab4069067673881f39342b588)). ([#2507](https://github.com/TanStack/db/pull/2507))

  Compared with that package, it adds a `syncMode` option (`'on-demand'` by default, or `'eager'` to load the whole table), `parse` and `serialize` column conversions, a `defaultStringCollation` option, and materialization from a `DbClient`. Composite collection keys are now JSON arrays. `queryOnce` is now `experimental_queryOnce`, which runs only `count`, `sum`, and `avg` of plain columns on the server and always resolves to TanStack DB's `queryOnce` result.

### Patch Changes

- Updated dependencies [[`caa134a`](https://github.com/TanStack/db/commit/caa134ab43aa9d0f39180654af4522bc1ee1233e), [`c54b6f3`](https://github.com/TanStack/db/commit/c54b6f30ba7af9b146cdbcc7797ffc7035124629), [`bc9de77`](https://github.com/TanStack/db/commit/bc9de77d60d3602f02dc5c1ace0520ab7784cd26), [`777ead8`](https://github.com/TanStack/db/commit/777ead8611e3329af54a4c451122e91344796e1e)]:
  - @tanstack/db@1.0.0-rc.1.7
  - @tanstack/query-db-collection@1.5.4
