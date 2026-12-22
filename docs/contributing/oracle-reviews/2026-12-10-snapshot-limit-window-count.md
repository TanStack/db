# A snapshot limit is a window count, 2026-12-10

Issue [#2491](https://github.com/TanStack/db/issues/2491), slice 3.
`Collection.currentStateAsChanges({ orderBy, limit })` passed a raw limit to
its ordered-key selection. On this branch an unindexed scan returned no row
for any limit below one (`limit! <= 0`), every row for `Infinity` or `2 ** 63`,
and one row for `1.5`; an index took two rows for `1.25`, because a BTree take
runs while it holds fewer rows than the count. On `main`, `limit: -1` sorted
every row and dropped the last one.

Commits: oracle `14550ed87`, production `b5506eb3e`, receiving witness
`666d3c872`, production `a0672bc5f`.

## Law

A snapshot limit is a PostgreSQL window count. A fraction rounds to the
nearest integer with halves away from zero; a count that rounds below zero,
NaN, an infinity, or 2^63 or more throws `RangeError("Invalid window count")`
before any index or row is read; a limit of 0 returns no row. Authority:
the window-count rule of `query.limit()` (`normalizeWindowCount` in
`packages/db-ivm/src/normalize-window-count.ts` and the `limit()` JSDoc of
`packages/db/src/query/builder/index.ts`), with AGENTS.md "Code Weight and
Fail-Fast Design": an invalid argument is a contract breach, and it throws.

The model in `cursor-oracle.property.test.ts` states the rule on its own
terms: the truncated integer, plus one step away from zero when the exact
fraction that truncation drops is at least one half; no bigint for a
non-finite number, a negative count, or a count of 2^63 or more. It does not
import `normalizeWindowCount`.

A second law protects a neighbor: an admitted live-query window keeps an
optimistic source delete valid, even where offset + limit passes 2^63. Its
authority is the pagination owner's PostgreSQL window law (valid authored
bounds are admitted) and the `requestAndObserve` rule that "valid authored
bounds can have an int8-overflowing prefix or grow past it".

## Public paths

| API | Reaches `currentStateAsChanges` with a raw limit? | Evidence |
| --- | --- | --- |
| `CurrentStateAsChangesOptions.limit` (`collection.currentStateAsChanges`) | Yes | Normalized at the ordered branch; `cursor.filtered-bounded-scan`, `-host`, `cursor.indexed-snapshot` |
| `SubscribeChangesSnapshotOptions.limit` | No: no API takes this exported type | No change |
| `SubscribeChangesOptions.limit` (`@internal`) | No: `subscribeChanges` passes it to `requestSnapshot` without `boundedPrefix`, so only `loadSubset` reads it | No change; see Limits |
| `CollectionSubscription.requestSnapshot({ limit, boundedPrefix })` | With `boundedPrefix` only. The live-query loader is its one caller, with a count that `requestAndObserve` keeps below 2^63 | Inherits the normalization |
| `CollectionSubscription.readOrderedSnapshot` (loader-internal) | Yes, with offset + limit, which can reach 2^63 | A prefix of 2^63 or more reads every row (`a0672bc5f`); `pagination.numeric-scan`, `-indexed` |
| `CollectionSubscription.requestLimitedSnapshot({ limit })` | No: it reads `index.take*` directly and refuses a falsy limit as "limit is required" | No change; see Limits |

## Evidence

- **Reach.** At fixed seed 24910003 the generated campaign of
  `cursor.filtered-bounded-scan` enters every window state: a limit of minus
  one or less (20 histories), from minus one half to above minus one (1), a
  nonzero or negative-zero limit that rounds to zero (14), a positive half (1),
  a fraction below one half above one (2), a fraction above one half (1), NaN
  (3), Infinity (5), -Infinity (4), 2^63 or more (10), and 2^53 to below 2^63
  (4). Each state also has a constructed history over the generated base,
  which each campaign runs five times. The host property's counts are within
  one of those. `cursor.indexed-snapshot` enters `the index route refuses an
  invalid limit` in 11 generated histories; `the index route rounds a
  fraction below one half down` only by construction. The pagination state
  `optimistic departure past bigint` is entered by 1 to 3 generated histories
  per campaign of `pagination.numeric-scan` and `-indexed`, and five times by
  construction.
- **RED.** `pnpm vitest run tests/cursor-oracle.property.test.ts` on
  `14550ed87`: 91 failed, 283 passed. Every failure is law `window count`.
  The widened `cursor.refused-limit-message` (limits -1, 1.5 and NaN without
  an order) passes: the refusal of a limit without an order comes first.
  For the neighbor: `vitest run tests/query/pagination-oracle.property.test.ts
  -t "pagination.numeric-(scan|indexed)"` on `666d3c872`: 10 failed, every
  one at checkpoint `optimistic departure` with `RangeError`; the same
  command with `change-events.ts` of `77ce9aef3` passes.
- **GREEN.** On `a0672bc5f`: the cursor oracle passes 374 of 374, the
  pagination oracle 1,106 of 1,106, and `oracle-replay.test.ts` 125 of 125.
- **Mutants.** Against `b5506eb3e`, each fails the cursor oracle under law
  `window count`: the original defect (no normalization, `limit <= 0` returns
  no row; 93 failures), rounding without refusal (78), a refusal of only a
  rounded count below zero, which accepts -0.5 (13), and truncation (21).
  Against `a0672bc5f`, `<=` for `<` in `readOrderedSnapshot` fails 4
  pagination units at `optimistic departure`.
- **Gaps.** `pnpm gap-report --package packages/db --source
  src/collection/change-events.ts --config vitest.index-scans.config.ts --seed
  24910003 --contexts 5`: run `1aa8772ea829` on `77ce9aef3` (180 mutants, 165
  killed, 2 crashed, 15 gaps) and run `8c862d7ba055` on `a0672bc5f` (181, 166,
  2, 15). The 174 shared keys keep their outcome, so no kill is lost. The 6
  keys that left are anchored on the edited lines; their 7 successors are
  killed. `currentStateAsChanges` (34 killed) and `getOrderedKeys` (51
  killed) have no gap. The 15 gaps are in `createFilterFunctionFromExpression`
  (2) and `createFilteredCallback` (13), which this work does not change.
  For `subscription.ts`, `pnpm gap-report --package packages/db --source
  src/collection/subscription.ts --diff-base 666d3c872 --seed 24910003
  --contexts 5`, run `c609223110f4` on `a0672bc5f`, judges the 3 mutants on
  the changed line: all killed. Removing the call and dropping the limit
  fail `includes-work.ordered-window-fixed`; `<=` for `<` fails
  `pagination.numeric-scan` on the constructed history. The run is
  provisional: 6 of 123 owner files fail in the gap runner outside their
  tests ("Digest already called"), and no mutant waits on them. Those files
  pass in the full suite.
- **Suite.** The whole `@tanstack/db` suite at `a0672bc5f`: 441 files,
  58,895 tests, none failed.
- **Code weight.** `pnpm size:compare --files`, with the cached `origin/main`
  baseline, on the production files of `a0672bc5f` and of `77ce9aef3`: the
  typical app (eager) grows by 25 raw bytes, 22 gzip and 52 Brotli;
  `change-events.js` by 4 raw bytes and `subscription.js` by 21. The
  normalization reuses `normalizeWindowCount`, which the query builder
  already ships. The 21 bytes are the bigint guard of `readOrderedSnapshot`.
  The alternatives were weighed, not measured: a guard at the loader's two
  offset + limit sums costs two sites; a `Math.min` clamp turns an omitted
  limit into NaN; and the zero-limit early return, which could pay for it,
  is a fast path whose removal the work bound of the host property rejects.

## Limits

- The snapshot at the requested limit has no comparison bound.
- An invalid limit without an order meets the refusal of a limit without an
  order first; the refused-limit property judges that for -1, 1.5 and NaN.
- `CollectionSubscription.requestLimitedSnapshot` and the provider limit of
  `requestSnapshot` (`limit + overlay` to `loadSubset`) are not normalized.
  Their callers are the live-query loader, which passes canonical counts, and
  the `@internal` `subscribeChanges` option. A raw count there is not judged.
- The pagination witness deletes one delivered row and rolls it back. It does
  not judge the window while the delete is pending; the ordered-work owner
  judges that for small windows.
