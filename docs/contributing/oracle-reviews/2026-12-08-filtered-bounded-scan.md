# Filtered, bounded snapshot scans, 2026-12-08

Issue [#2491](https://github.com/TanStack/db/issues/2491), slice 3. Parent
commit: `191f411cd`. This record covers the candidates of slice 3 that
[#2502](https://github.com/TanStack/db/pull/2502) left open.

## Candidates and their measurements

Each candidate was applied alone to `191f411cd` and measured before any
production edit on this branch. Wall time on the shared host varied by 15% to
25% between two builds of the same commit, so the measure is user-mode
instructions per operation (`perf stat -e instructions:u`, the difference of
two runs with different iteration counts). Four builds of `191f411cd` agree
within 3% on every row below, except one indexed-snapshot run at 5%. All rows
use 10,000 issues, half of them open.

| Operation | Instructions on `191f411cd` | This branch |
| --- | ---: | ---: |
| Unindexed snapshot, WHERE, order, limit 50 | 42.1 M | 0.31× |
| Unindexed snapshot, order, limit 50 | 67.8 M | 0.28× |
| Unindexed snapshot, WHERE, order, no limit | 43.7 M | 0.80× |
| Unindexed snapshot, WHERE | 13.7 M | 0.66× |
| Indexed snapshot, WHERE, order, limit 50 | 0.48 M | 0.82× |
| Live query, visible delete, manual indexes | 19.7 M | 0.81× |
| Live query, cold hydrate, no index | 150.3 M | 0.91× |
| B-tree index build, 10,000 numbers | 124.5 M | 0.79× |

Kept:

- Bounded selection for an unindexed ordered snapshot with a limit.
- One callback path for stored-row scans, used by the filtered scan and by
  the ordered scan, with the stored-field prefilter.
- A direct comparison of two numbers in `ascComparator`.

Not kept, because no measurement separated them from the parent: skipping the
sort of a single-key B-tree bucket, a nullish-free `ReverseIndex` read, and
virtual-property enrichment without a snapshot object. The index-scope numeric
shortcut in `makeComparator` measured 4% to 7% on indexed reads, but no owner
in the gap selection could see a wrong version of it, so it is not in this
change. `#2502` already decided the intersection order (the first bucket's key
order), so "walk the smallest set first" is closed. The combined `eq` and `in`
prefilter has no benchmark case, and it was not measured.

The 84-case benchmark passes its regression gate in both run orders. Its
overall ratios (0.89× writes and 0.84× cold hydrate with the parent first,
0.98× and 0.96× with the branch first) are within that host's noise and are
not a timing claim.

## Evidence

- **Law.** An unindexed `Collection.currentStateAsChanges` returns the stable
  ordered prefix of the visible rows that pass WHERE. A snapshot with limit `k`
  over `m` passing rows makes at most `m * (1 + 2 * ceil(log2(2k)))` order
  comparisons. A limit without an order is refused. Authority: the snapshot
  options and the refusal message of `currentStateAsChanges`, stable
  `Array.prototype.sort`, SQL equality for WHERE, and the slice 3 work target
  of issue #2491 ("bounded work with index modes none and manual"). The
  ordering and WHERE laws are adopted laws of the cursor and WHERE owners. The
  comparison bound is a new sentence of the work target: its formula is this
  change's proposal.
- **Reach.** Nine declared states in `cursor.filtered-bounded-scan`, seven in
  `cursor.filtered-bounded-scan-host`. Each is entered by five constructed
  histories in the fixed-seed campaign and five in the random campaign.
- **RED.** On `191f411cd` production with the final oracle:
  `pnpm --filter @tanstack/db exec vitest run tests/cursor-oracle.property.test.ts`
  fails `cursor.filtered-bounded-scan` in both campaigns at "64 bit-reversed
  ranks under limit one", law `comparison bound`. The shrunk history has 16
  rows: "49 order comparisons exceed 48". The ordering, WHERE and
  optimistic-state checks of that property pass on the parent. The host
  property cannot run on the parent: it calls the stored-row scan interface
  that this change redefines, so its failures there are not RED evidence.
- **GREEN.** The same command passes all 135 tests on this branch. The whole
  `@tanstack/db` suite passes at `764fb2be7` and, after the code-weight
  refactors below, at `5b765dc5d`: 440 files, 58,244 tests.
- **Mutants.** `pnpm gap-report --package packages/db --source
  src/collection/change-events.ts,src/utils/comparison.ts --config
  vitest.index-scans.config.ts --seed 24910003 --contexts 4`, on the parent and
  on this branch, with the same seven owners:

  | | Mutants | Killed | Gaps |
  | --- | ---: | ---: | ---: |
  | `191f411cd` | 484 | 280 | 204 |
  | This branch | 505 | 337 | 168 |

  Of 457 shared keys, none that the parent killed survives, and 25 that
  survived on the parent are killed. All 48 new keys are killed. The eight
  mutants that remove the stored-row prefilter or the retained prefix change
  no result; the work bound of the host property kills them.

## Code weight

`pnpm size:compare` against `191f411cd`, at `5b765dc5d`: `@tanstack/db`
shrinks by 113 bytes gzip and 180 bytes Brotli. The typical app (eager)
shrinks by 189 raw bytes, 80 gzip and 25 Brotli; its lazy chunk does not
change in raw bytes.

The bounded selection and the numeric comparison alone grew the package by
111 bytes gzip and the typical app by 220 raw bytes. These refactors of the
code around them pay for that growth. None changes a result:

| Refactor | Raw bytes |
| --- | ---: |
| `ascComparator` places nulls with one rule | -46 |
| One collector and one filter test for key scans and row scans | -51 |
| `optimizeCollectionExpression` states the unoptimized result once | -50 |
| `ensureIndexForField` loses a field name that nothing read | -137 |
| An index comparator reverses with one swap | -45 |
| The single-use `scan` helper is inline | -10 |
| An order term that is a field reference uses the single-row compiler | -26 |
| `getCollectionIndexRuntime` is one expression | -44 |
| A replay's baseline rows come from the collection's entries | -108 |
| `auto-index.ts` loses its unreachable advice path | -121 |

The typical app ships 29 bytes of the fourth row and none of the last: it
does not load `auto-index.js` or the includes compiler. Brotli moved by up to 100 bytes in either
direction between steps that each removed raw bytes, so the Brotli numbers
are less stable than the raw and gzip numbers.

Tried and not kept:

- One scan loop over `keys()` and `get()` for both sources removed the
  synced-row branch, but it measured 1.00× on the filtered scan against 0.66×
  with the branch. The branch stays.
- The index-scope numeric shortcut, the `filterFn &&` test of the prefilter,
  and the `row &&` guard of the stored-row scan are removed.
- Compiling the WHERE filter one time for the three paths that use it would
  move the throw of an expression that cannot compile ahead of the index
  path. That changes behavior, so the paths stay separate.
- Without the empty-index tests of `findCollectionIndex` and
  `optimizeCollectionExpression` (-40 raw, -3 gzip in the typical app), a
  collection without an index reaches the index optimizer, and with it the
  fallback after the optimizer throws. The tests stay.
- One result array for every path of `currentStateAsChanges` (-47 raw) would
  hold the rows of a scan that threw when the fallback scans again. Each
  scan keeps its own array.

## Open gaps in the changed functions

These mutants survive on the parent and on this branch. This change does not
close them, and no allowance exists for them.

- `ascComparator`, 2 of 18 (see "Comparator order laws" below): the Date
  pair check and the Temporal pair check, each with `&&` replaced by `||`.
  Both change only a Date or a Temporal value beside a value of another kind,
  and no contract states that order.
- `currentStateAsChanges`, 15: the production-only message of the refused
  limit (2), `optimizedOnly` on an unindexed WHERE (1), and the fallback after
  the index optimizer throws (12). `CurrentStateAsChangesOptions.optimizedOnly`
  has no documented contract, and no owner history makes the optimizer throw.
  The section below removes the fallback and its 12 mutants.
- `getOrderedKeys`, 3: a multi-term order with an index on its first term,
  index creation under `autoIndex: 'eager'`, and a throwing getter on the
  order path. Its index-path closure `filterFn` is unchanged; its 6 gaps on
  the parent remain.
- `CollectionStateManager.entriesPassing`, 1: a scan that ignores the
  prefilter returns the same rows. Only work separates it, and every history
  that builds a Collection reads `performance.now()` in `lifecycle.ts`, so the
  gap check judges no work there. Closed on 2026-12-09 by the stored-row scan
  owner; see the follow-up below.

## Comparator order laws

The 18 gaps of `ascComparator` were open because the comparison owner checked
order axioms, which a wrong but consistent order also satisfies. Three
properties in `packages/db/tests/comparison-oracle.property.test.ts` now
state the owed order.

- **Law.** `comparison.string-collation`: two strings order by the configured
  collation, and a custom function receives each compared pair of strings
  and no other value. Authority: `StringCollationConfig` (lexical, locale
  with `locale` and `localeOptions`, custom `compare(a: string, b: string)`).
  `comparison.array-order`: the first differing element decides, then the
  lengths, under either null placement. Authority: the owner's earlier array
  laws (equal copies tie, a proper prefix comes first) and `CompareOptions`
  nulls; "the first difference decides" follows PostgreSQL array comparison
  and is this change's proposal. `comparison.symbol-order`: a symbol ties only
  with itself, two symbols order oppositely and repeatably, and a symbol
  follows a number. Authority: the retained unit example "gives symbols a
  stable total order" in `comparison.test.ts`. The design grammar trigger
  "three or more gaps in one function" fired; the model is one pure function
  from the history with one branch for each pair kind.
- **Reach.** Thirteen declared states: six for strings, four for arrays,
  three for symbols. Each is entered by five constructed histories in the
  fixed-seed campaign and five in the random campaign.
- **Before and after.** No RED: production already met the three laws.
  `pnpm --filter @tanstack/db exec vitest run
  tests/comparison-oracle.property.test.ts` passes 274 tests before and after
  the production edit.
- **Mutants.** `pnpm gap-report --package packages/db --source
  src/utils/comparison.ts --config vitest.index-scans.config.ts --seed
  24910003 --contexts 4`, `ascComparator` only:

  | Run | Production | Mutants | Killed | Gaps |
  | --- | --- | ---: | ---: | ---: |
  | `565097473531` | `008d082f8`, earlier owner | 98 | 80 | 18 |
  | `e325a07aab95` | `008d082f8`, three new laws | 98 | 93 | 5 |
  | `d85870ff26a3` | reference kinds simplified | 90 | 88 | 2 |

  The new laws kill 13: `custom collation calls` 1, `string collation` 3,
  `array order` 4, `symbol order` 5. Three survivors of the second run could
  change no sign: `>` against `>=` between kinds that differ, and two on the
  separate exit for an identical symbol, whose identity sequence already
  gives zero. The production edit removes that code: the kinds order by their
  difference, and the outer test and the symbol exit are gone. Of 292 keys
  shared with the first run, none that was killed survives; 14 keys are gone
  and all 6 new keys are killed. Fifteen calibrations, each bound to a
  constructed history, fail under their named law.
- **Code weight.** `pnpm size:compare --base HEAD --exact-base --packages db`
  for the production edit: `@tanstack/db` shrinks by 23 minified bytes, 12
  gzip and 37 Brotli; the typical app (eager) by 23 raw and 9 gzip.
- **Limits.** Strings over seven characters of the Basic Multilingual Plane,
  the locales `en` and `sv` with the `numeric` option, and one custom
  function; arrays of at most four integers or nulls, not nested;
  unregistered symbols. The sign of a string beside a number is not claimed.
  The two open gaps needed a law for a Date or a Temporal value beside a
  value of another kind; the next section states it.

## Order across kinds (2026-12-09)

The maintainer decided on 2026-12-09 that values of different kinds order as
SQLite and PostgreSQL order them, that the unindexed sort agrees with the
indexed one, and that `ascComparator` uses the index rule for mixed kinds.
This closes the two gaps that the section above left open.

- **Law.** Four properties in the comparison owner, new, with that decision
  as authority. `comparison.mixed-kind-order`: a scan orders two values of
  different kinds by class (numeric, array, binary, plain object, each
  Temporal type by name, string, symbol); numbers, bigints, booleans and
  Dates are the numeric class and order by value, a Date as its timestamp,
  with NaN and an invalid Date last; two Temporal types throw.
  `comparison.scope-agreement`: the index scope returns the scan's sign for
  every pair that a scan orders, except a bigint or a boolean beside a
  numeric value of another type. `comparison.index-only-order`: where a scan
  throws or orders by identity, an index orders by content, and it keeps the
  type-name order bigint, boolean, number. `comparison.where-non-finite`:
  the compiled `eq`, `gt`, `gte`, `lt` and `lte` treat NaN and an invalid
  Date as equal to each other and greater than every number and Date; it
  owns `isUnorderable`, which the comparator no longer calls. The design
  grammar trigger "the work changes or simplifies an existing model" fired:
  the model is one list of classes and one function with a rule for each
  sentence.
- **One changed statement.** The first oracle commit stated the index rule in
  full for a scan: every bigint before every boolean before every number. On
  the production change that law passed, and the on-demand window history of
  the mixed-kind public-order owner failed: `expected [ 'four', 'three' ] to
  deeply equal [ 'three', 'four' ]`, a `4n` published before a `3`. A
  provider pages a column of numbers and bigints by value, as SQLite compares
  INTEGER and REAL, and the cursor it receives (`canExpressCursorOrder`)
  assumes that order. The scan law now keeps the numeric class one class, and
  the index order of these types is unchanged and open (below).
- **Reach.** Every declared state has one constructed history, entered by
  five generated bases in the fixed-seed campaign and five in the random
  campaign: ten states of the mixed-kind law, four of scope agreement, six of
  the index-only law, two of the WHERE law.
- **RED.** `pnpm --filter @tanstack/db exec vitest run
  tests/comparison-oracle.property.test.ts` on the unchanged comparator
  (`1fd3a377e` with the oracle commits): 28 failing units, 19 under
  `mixed-kind order` and 9 under `scope agreement`. A scan put `10` before
  `new Date(5)`, tied `5` with `'abc'`, put `'a'` before a plain object and
  NaN after `'a'`; an index did not.
- **GREEN.** The same command after the production change: 387 tests pass.
  The eight oracle files of `vitest.index-scans.config.ts` pass.
- **Mutants.** `pnpm gap-report --package packages/db --source
  src/utils/comparison.ts --config vitest.index-scans.config.ts --seed
  24910003 --contexts 4`:

  | Run | Production | Function | Mutants | Killed | Gaps |
  | --- | --- | --- | ---: | ---: | ---: |
  | `8cad1e1e7316` | before | `ascComparator` | 84 | 82 | 2 |
  | `acd4a2c1f23d` | after | `ascComparator` | 108 | 108 | 0 |
  | `8cad1e1e7316` | before | `makeComparator` | 47 | 22 | 25 |
  | `acd4a2c1f23d` | after | `makeComparator` | 4 | 4 | 0 |
  | `8cad1e1e7316` | before | `indexObjectKind` | 17 | 7 | 10 |
  | `acd4a2c1f23d` | after | `indexObjectKind` | 17 | 17 | 0 |
  | `8cad1e1e7316` | before | `comparison.ts` | 293 | 184 | 109 |
  | `acd4a2c1f23d` | after | `comparison.ts` | 274 | 219 | 55 |

  The baseline run was taken two commits before `1fd3a377e`, with the same
  production code. Of 204 keys in both runs, none that was killed survives;
  89 keys are gone and all 70 new keys are killed. The new laws are the
  first to reject 72 mutants: `mixed-kind order` 27, `index-only order` 28,
  `scope agreement` 11, `where non-finite order` 6. The two survivors of the
  section above (`&&` to `||` in the Date pair test and in the Temporal pair
  test) have no code left: a Date now leaves through its timestamp, and a
  Temporal value beside a plain object must order by kind. A first run of
  the production change (`ee3e73d26d38`) left two `<` against `<=` survivors
  on name comparisons that ran only for unequal names, one mutant that threw
  in a driver of another owner, and the invalid-Date branch of
  `isUnorderable` unreached; the last two oracle and production commits
  close them. Twenty-seven calibrations, each bound to a constructed history, fail
  under their named law. The 55 gaps that remain are in functions that this
  change does not edit.
- **Code weight.** `pnpm size:compare --base 1fd3a377e --exact-base
  --packages db --files`: `utils/comparison.js` shrinks by 98
  minified bytes; the typical app (eager) by 101 raw, 33 gzip and 29 Brotli.
  The branch against `191f411cd`: the typical app (eager) is 161 gzip bytes
  smaller. The index-scope wrapper of `makeComparator` is gone, and
  `ascComparator` no longer calls `isUnorderable`.
- **Work added to same-kind comparisons.** None for two numbers (the first
  statement is unchanged) or for a nullish operand. Two strings under a
  custom or locale collation skip the two `isUnorderable` calls that ran
  before them. Two Dates take one recursive call that ends in the numeric
  path. Two bigints, two booleans, two lexical strings and two arrays pay
  two `instanceof Date` tests and one comparison of type names, in place of
  two `isUnorderable` calls. Two plain objects and two binary values in a
  scan pay two `indexObjectKind` calls before the identity order.
- **Limits.** One value shape for each kind, built from an integer from -3
  to 3. Functions, arrays whose elements mix kinds, cross-realm values and
  boxed primitives are not generated. No public query result is observed:
  the comparator returns are the checkpoint, and the mixed-kind
  public-order owner stays the receiving witness.

Open, for the maintainer:

- An index orders bigint, boolean and number by type name (`10n` before
  `2`); a scan, SQLite and PostgreSQL order a bigint and a number by value.
  No query result shows the index order, because an index whose values mix
  these types serves no ordered read or range. Joining the index to the
  numeric class would make scope agreement hold for every pair that a scan
  orders and would remove the `index ||` test in `ascComparator`.
- `compareOrderByValues` in `db-sqlite-persistence-core` is a copy of the
  earlier comparator. Its in-memory fallback still puts primitives before
  objects and every number before a Date.
- With mixed-kind order equal in both scopes, `supportsOrderOptimization`
  could serve an ordered read from an index that mixes Dates, numbers and
  strings. It refuses every mixed index today.

## The index joins the numeric class (2026-12-09)

The maintainer decided on 2026-12-09 that sorting is consistent: every
production path that orders values orders them the same way, an index too
orders bigint, boolean, number and Date by value (NaN and an invalid Date
last), and the law has a production driver for each sorting path. This
closes the first open item above.

- **Law.** The mixed-kind law, changed with that decision as authority.
  `comparison.scope-agreement` loses its exception for a bigint or a boolean
  beside a numeric value of another type; `comparison.index-only-order`
  loses the type-name order of bigint, boolean and number. The model loses
  `indexNumericPlace`. Five new properties judge the same law, with the same
  model, through a driver for each sorting path: `.index` (BTreeIndex and
  BasicIndex `takeFromStart`, `take`, `rangeQuery`, natively and through
  `ReverseIndex`), `.snapshot` (`currentStateAsChanges` with `orderBy`, on a
  scan and on an eager index), `.live-query` (`orderBy` with and without
  `limit`, rows arriving after preload), `.pooled-live-query` and
  `.limited-snapshot` (one `requestLimitedSnapshot` page). A history is a set
  of up to six rows of different kinds, at most one Temporal value; the model
  groups the rows that the pair rule ties, and the check accepts any order
  inside a group and a prefix for a bounded read. The design grammar trigger
  "the work changes or simplifies an existing model" fired: the model loses a
  branch, and the row model is the pair rule applied to a sort.
- **Sorting paths.** The comparator, `src/utils/comparison.ts`
  (`makeComparator`, `ascComparator`, `descComparator`): the comparator
  properties. The index scope, `src/indexes/base-index.ts` (`compareFn`), as
  `BTreeIndex` (`src/indexes/btree-index.ts`, its tree and
  `take`/`takeFromStart`/`rangeQuery`) and `BasicIndex` store and read with
  it, and `ReverseIndex` (`src/indexes/reverse-index.ts`): `.index`.
  `getOrderedKeys` in `src/collection/change-events.ts`, on the index route
  and the bounded and full scan: `.snapshot`. `processOrderBy` in
  `src/query/compiler/order-by.ts` (the clause comparators and the source-row
  comparator of the loader), compiled to the D2 order-by and top-k operators:
  `.live-query`. `rowComparator` in `src/query/pooled-live-query.ts`:
  `.pooled-live-query`. `requestLimitedSnapshot` in
  `src/collection/subscription.ts`: `.limited-snapshot`. `@tanstack/db-ivm`
  orders rows only with the comparator it receives; `compareKeys` orders
  keys, not values. `buildCursor` in `src/utils/cursor.ts` builds a predicate
  that the provider evaluates and encodes no local order: the cursor owners
  judge it. `compareValues` serves the WHERE operators, which
  `comparison.where-non-finite` and the WHERE owners judge.
- **Reach.** Every declared state has a constructed history entered by five
  bases in each campaign. Generated histories in the fixed and the random
  campaign (100 runs for `.index`, 25 for the others) entered the RED state,
  rows of bigint, boolean and number whose values order against their type
  names: `.index` 9 and 7, `.snapshot` 2 and 0, `.live-query` 2 and 1,
  `.pooled-live-query` 2 and 2, `.limited-snapshot` 2 and 3; scope agreement
  1 and 0. "An ordered snapshot that an index serves" (values of one type
  domain) is reached only by its constructed history.
- **RED.** `pnpm --filter @tanstack/db exec vitest run --config
  vitest.index-scans.config.ts tests/comparison-oracle.property.test.ts` on
  `7c9aec8b8` with the oracle commit `99e0f99a6`: 34 failing units, 16 in
  `.index`, 13 in `.limited-snapshot` and 5 in scope agreement. An index of
  `10n`, `2`, `true` and `0.5` read `10n`, `true`, `0.5`, `2`. The snapshot,
  live-query and pooled drivers passed: those paths sort in the values
  scope.
- **GREEN.** The same command after `e24f64fbf`, and the eight oracle files
  of the config: 1415 tests pass (1419 after `f5d73121f`). The full
  `@tanstack/db` suite at `4fc38d2db`: 441 files, 58686 tests pass, no type
  errors.
- **Mutants.** The original defect (`index ||` restored) fails 33 units in
  the same three properties. Hand mutants of the paths that passed RED each
  fail their driver: a reversed pooled row comparator (12 units), an orderBy
  clause comparator that ignores the direction (11), an unsorted scan (9).
  A bounded scan that admits a row tying its last row (`>=` to `>`)
  survives: it changes only the order of tied rows, which the law leaves
  free. Gap runs, `pnpm gap-report --package packages/db --source
  src/utils/comparison.ts,src/collection/change-events.ts --config
  vitest.index-scans.config.ts --seed 24910003 --contexts 4`, on one Arclet:

  | Run | Commit | Function | Mutants | Killed | Gaps |
  | --- | --- | --- | ---: | ---: | ---: |
  | `eb9ebe66653b` | `7c9aec8b8` | `ascComparator` | 108 | 108 | 0 |
  | `174c755e10e6` | `4fc38d2db` | `ascComparator` | 107 | 107 | 0 |
  | `eb9ebe66653b` | `7c9aec8b8` | `descComparator` | 4 | 4 | 0 |
  | `174c755e10e6` | `4fc38d2db` | `descComparator` | 4 | 4 | 0 |
  | `eb9ebe66653b` | `7c9aec8b8` | `makeComparator` | 4 | 4 | 0 |
  | `174c755e10e6` | `4fc38d2db` | `makeComparator` | 4 | 4 | 0 |
  | `eb9ebe66653b` | `7c9aec8b8` | both files | 450 | 380 | 70 |
  | `174c755e10e6` | `4fc38d2db` | both files | 449 | 379 | 70 |

  Of 444 keys in both runs, one that was killed survived:
  `indexObjectKind:binary-swap` (`||` for `&&` in the calendar test), which
  the baseline killed only by a random history of scope agreement (two
  Durations of negative seconds, whose field text orders against their
  values). `f5d73121f` keeps that pair as a constructed history and a
  calibration. Four `makeCheckedComparator` mutants that the baseline left
  unreached crashed the new index drivers; the row drivers now record a
  production error as the path's answer, and a checked comparator that
  returns undefined fails 41 units under the mixed-kind law. Six keys of the
  removed `index ||` condition are gone; the five keys of the new condition
  are killed. One `makeCheckedComparator` key went from unreached to killed.
  A partial run of the same command with `--contexts 1 --only` on those
  eight keys (`utils/comparison.ts:M126`–`M129`, `M139`–`M141`, `M144`) at
  `f5d73121f`, run `7ef73a43b32f` on Classic Arca: 8 killed, 0 gaps. The
  `indexObjectKind` survivor falls to `scope agreement`, the four crashed
  `makeCheckedComparator` mutants to `mixed-kind order`. A full rerun at
  `f5d73121f` was not taken.
- **Code weight.** `pnpm size:compare --files` against `191f411cd`: the
  typical app (eager) is 479 raw and 175 gzip bytes smaller (474 and 170
  before this change); `utils/comparison.js` shrinks by 138 bytes in all.
  The `index ||` test is gone; the `index` argument stays, because the
  Temporal and binary branches of an index still need it.
- **Work added to a hot path.** None. The numbers-only path stays the first
  statement of `ascComparator`, and the change removes one test from the
  mixed-type branch.
- **Limits.** One row of each kind and no nulls; within-kind order belongs to
  the same-type properties. The snapshot index route only for values of one
  type domain, because the planner admits no other. One
  `requestLimitedSnapshot` page without a cursor.

Open, for the maintainer:

- `BaseIndex.supportsOrderOptimization` and `canOptimizeRangeFor` still
  refuse an ordered read or a range over values of more than one type
  domain. An index of mixed numeric values now orders them as a scan does,
  so admission could treat bigint, boolean, number and Date as one domain.
  Before that, a later `requestLimitedSnapshot` page must load the rows that
  tie its boundary by the comparator: it loads them with `eq`, which misses
  `2n` beside a boundary of `2`, and `index.take` then skips the tie. No
  query reaches this today; a direct `setOrderByIndex` call does.
- `compareOrderByValues` in `db-sqlite-persistence-core` is unchanged (out
  of scope; an issue is being filed).

## The optimizer-throw fallback (2026-12-09)

The maintainer approved this removal on 2026-12-09. It changes what a caller
sees when an index type breaks `IndexInterface`.

The indexed WHERE path of `currentStateAsChanges` ran inside a `try`. Its
`catch` warned "Error processing where clause, falling back to full scan"
(warning 213) and scanned every row. The catch came with the first index
change ([#257](https://github.com/TanStack/db/pull/257), `dcfef51d4`). No
test, issue or document asks for it, and no other index read has one: the
ordered snapshot (`getOrderedKeys`) and the subscription's snapshot requests
let an index error reach the caller.

A probe through `Collection.currentStateAsChanges`, with a `BTreeIndex`, a
`BasicIndex` and no index, found these outcomes on `008d082f8`:

| Input | Outcome with the catch |
| --- | --- |
| `eq`, `in`, ranges and range pairs with symbol, BigInt, string, `null` and mixed-domain literals | Rows, no throw, no warning |
| A predicate with an unknown function, alone or under `and` | Warning 213, then `QueryCompilationError` |
| A malformed expression (`and` without arguments, a `null` argument, a function as `where`) | Warning 213, then `TypeError` or `QueryCompilationError` |
| A literal whose prototype read throws (a revoked `Proxy`) | Warning 213, then that error |
| 4,000 nested `and` | Warning 213, then `RangeError` |
| A custom index type whose `lookup` or `matchesField` throws | Warning 213, and the rows of a full scan |
| A row with a throwing enumerable getter | The sync write throws; no snapshot |

No built-in index and no legal literal makes the optimizer throw. Every
error except a throwing custom index throws again from the scan, so the catch
adds only the warning and a second attempt. A custom index that throws from a
read contradicts `IndexInterface`. The four conditions of `AGENTS.md` for
recovery code do not hold: the condition does not occur in valid operation,
no public contract defines the recovery, the recovery hides a broken index
from the caller, and no test or oracle proved it.

What changes for a caller:

- A custom index type that throws from `matchesField`, `lookup` or
  `rangeQuery` during a WHERE snapshot without an order: the snapshot throws
  that error. Before, it returned the rows of a full scan and logged warning
  213. `subscribeChanges` with `includeInitialState` and a WHERE reads the
  same snapshot, so it throws there too.
- A WHERE expression that cannot compile, or is malformed: the same error as
  before, without warning 213 in front of it.
- Warning 213 no longer exists. Its entry leaves `docs/errors.md`.

Evidence:

- **Law.** New, proposed: `cursor.where-snapshot-failure`. For every WHERE
  snapshot without an order in which an index read or the compilation of the
  predicate throws, `currentStateAsChanges` throws that error and writes no
  console warning, with and without `optimizedOnly`. Authority: `AGENTS.md`,
  "Separate Valid Edge Cases from Contract Contradictions". No design grammar
  trigger fired: one law, one model branch.
- **Reach.** Three declared states: the index throws on a value read, the
  index throws on the field match, and the predicate names an unknown
  function. Each is entered by five constructed histories in the fixed-seed
  campaign and five in the random campaign. The generated campaigns entered
  them 17, 15 and 18 times (seed 24910003) and 16, 11 and 23 times (random).
  The driver reports an index state only when the index threw.
- **RED.** On `730b98122` (the property over unchanged production),
  `pnpm --filter @tanstack/db exec vitest run tests/cursor-oracle.property.test.ts`
  fails 10 units of the property: both campaigns, the three constructed
  states in each, and both calibrations, whose clean run fails. The shrunk
  history is one `eq` on an empty Collection: the snapshot returns `[]` with
  one warning where "the index cannot answer" is owed. The other 141 tests
  pass.
- **GREEN.** On `ea6370d0a` the same command passes all 151 tests. The whole
  `@tanstack/db` suite passes there: 440 files, 58,260 tests.
- **Mutant.** A hand mutant that keeps a catch, warns, and throws the error
  again fails the same 10 units on the warning count alone. Two calibrations
  reject a scanned result with a warning and a warning before the thrown
  error.
- **Gaps.** `pnpm gap-report --package packages/db --source
  src/collection/change-events.ts --config vitest.index-scans.config.ts
  --seed 24910003 --contexts 4`, run `b852c228da58`, against the
  `change-events.ts` mutants of run `565097473531` on `008d082f8`:

  | | Mutants | Killed | Gaps |
  | --- | ---: | ---: | ---: |
  | `008d082f8` | 199 | 159 | 40 |
  | `ea6370d0a` | 187 | 159 | 28 |

  All 187 keys are shared and keep their outcome. The 12 keys that leave are
  the unreached mutants of the catch. `currentStateAsChanges` keeps three
  gaps: the two on the production-only message of the refused limit, and the
  one on `optimizedOnly`.
- **Code weight.** `pnpm size:compare` against `191f411cd`: the typical app
  (eager) grows by 69 raw bytes, 44 gzip and 107 Brotli, where the branch
  before this change grew by 220, 108 and 159. `@tanstack/db` grows by 64
  bytes gzip, where it grew by 111.
- **Limits.** One custom index on an integer field; `eq`, `in`, `gt`, a `gt`
  and `lt` pair, and two `eq` under `or`; integer literals; at most 12 synced
  rows; no optimistic state. The property does not cover a failing index
  write, a host whose `get` or `entries` throws, a hostile literal, or the
  ordered snapshot and the subscription's own index reads, which never had
  the catch.

## Limits

One string order term (a field, or `coalesce` of it), WHERE absent or one or
two equality conjuncts with non-null literals, at most 72 synced rows, at most
three optimistic changes in one open transaction, limits 1 to 3 plus the zero
and unbounded snapshots. No index: indexed traversal and its tie order stay
with the reverse-index and ordered-work owners. The gap selection has seven
owners; a full-package gap run did not finish on the shared host, and six
oracle files fail its instrumented baseline there before any mutant runs.

## Follow-up: the stored-row scan (2026-12-09)

Commit `862c86a3b` adds `stored-row-scan.passing-rows` in
`packages/db/tests/stored-row-scan-oracle.property.test.ts`. Production does
not change.

### Why the mutant survived

The gap check marks a test as clocked when, during the test, a frame of the
test or of production reads the clock or makes a timer
(`oracle-gaps/capture-setup.mjs`, `__oracleGapsClock`). It judges work only in
a test that no run marks (`oracle-gaps/classify.mjs`, `baseline.work` and
`rose`). One history of the scan property makes these calls, all inside its
test:

| Call | Site | When |
| --- | --- | --- |
| `performance.now()` | `cleanup-queue.ts:6`, from `lifecycle.ts:573` | sync start and preload settlement, two reads with `gcTime: 0` |
| `performance.now()` and `setTimeout` | `cleanup-queue.ts:6` and `:82`, from `lifecycle.ts:609` | three more reads and one timer with the default `gcTime` |
| `new Date()` | `transactions.ts:390` | `createTransaction` |
| `new Date()` | `mutations.ts:305` and `:444` | each optimistic insert and update |

A fake clock in the driver does not help. `vi.useFakeTimers` reads
`Date.now()` and makes one real `setTimeout` when it installs, with the
driver's frame on the stack, so the installation itself marks the test. The
gap check gave the mutant the class `not-observed` in both arms of that
experiment, with and without a fake `performance.now` (runs `8b2cbee52db8` and
`d191d212dc39`).

### The repair

The repair belongs to the oracle's observations. The scan's contract is about
its own calls, and no public snapshot shows them: the snapshot tests every row
again, and a Collection copies each row when sync writes it, so a stored row
cannot count its reads. The new owner calls
`collection._state.entriesPassing` on a real Collection and records the rows
that `visit` receives and the keys that `enrichWithVirtualProps` runs for. An
explicit count is an ordinary law. It needs no judgment of work, so the clock
does not matter.

- **Law.** A stored-row scan visits exactly the visible rows that pass its
  prefilter, each one time, in the Collection's iteration order, with the
  row's fields and its key as `$key` (`visits`). It copies the rows that it
  visits and no other row (`copies`). Authority: the doc comment of
  `CollectionStateManager.entriesPassing` and of `StoredRowScan`, the
  iteration-order tie rule of `cursor.filtered-bounded-scan`, and the slice 3
  work target of issue #2491.
- **Reach.** Eight declared states and six constructed histories. Each
  campaign runs every construction five times. Entries per campaign, fixed
  seed and random alike: no optimistic state 10, beside optimistic state 20,
  failing insert 5, passing insert 5, update to failing 5, update to passing
  5, delete without an upsert 5, every row fails 5. The 100 generated
  histories of the fixed seed add 39, 26, 18, 14, 0, 1, 3 and 20.
- **GREEN.** `pnpm --filter @tanstack/db exec vitest run
  tests/stored-row-scan-oracle.property.test.ts` passes 28 tests. No RED
  exists: production is correct, and the oracle is new.
- **Mutants.** The scan that ignores its prefilter (`if (true || prefilter(row))`)
  fails all 14 campaign units under `visits`. The scan that copies each row
  before it tests it fails all 14 under `copies`. Five calibrations reject a
  missing reach observation, a visited failing row, a reversed visit order, a
  visited deleted row, and a copied failing row.
- **Gap check.** `pnpm gap-report --package packages/db --source
  src/collection/state.ts --config vitest.index-scans.config.ts --seed
  24910003 --contexts 4`, baseline run `7dd8eb4c7d1e` (seven owners) against
  run `60a7d6034891` (eight owners). Both have the same 930 keys.

  | | Killed | Gaps | `entriesPassing` killed |
  | --- | ---: | ---: | ---: |
  | `008d082f8` | 167 | 736 | 9 of 10 |
  | `862c86a3b` | 168 | 735 | 10 of 10 |

  No key that the baseline killed survives. The one new kill is the
  prefilter mutant, under `visits`. Two mutants in other functions changed
  from `crashed` to `timeout`; neither was a kill.
- **Limits.** One tag field with three values, at most 24 synced rows, three
  optimistic changes in one open transaction. A copy that does not go through
  `enrichWithVirtualProps` is not counted. The number of prefilter calls is
  not judged.

### Candidates not taken

- **A clock-free host that is the real state manager.** A real Collection
  cannot be built without the calls in the table above, and the explicit
  counts make clock freedom unnecessary for this law.
- **A lazy clock read at sync start.** Deferring the read at `lifecycle.ts:573`
  to the time a cleanup is scheduled would unclock no history that opens a
  transaction or mutates: `createTransaction` and each mutation call
  `new Date()` for a timestamp that they store. It would add production bytes
  for a test-only effect, so it is not proposed.

### The wider clocked class

A fake clock that is installed outside any test does unclock a
Collection-backed property. Experiment, not on this branch: install
`vi.useFakeTimers` with `Date`, the timers and `performance` from `beforeAll`
in the cursor oracle file, and declare `work: { ratio: 1 }` on
`cursor.filtered-bounded-scan`. With the cursor oracle as the only owner, the
prefilter mutant is then killed under `work bound` (run `36b884c7108e`). With
all eight owners, a rerun of the 363 mutants that survive today in `state.ts`
(344) and `change-events.ts` (19) gave (run `0d7f96de8bc6`, a partial run):

| | Rerun | Killed under `work bound` | Class changed to `extra-work` |
| --- | ---: | ---: | ---: |
| `state.ts` | 344 | 66 | 0 |
| `change-events.ts` | 19 | 0 | 1 |

The 66 are in 17 functions of `state.ts`: 17 in
`collectOptimisticChanges`, 11 in `commitNextPendingTransactionBatch`, 10 in
`enrichWithVirtualPropsSnapshot`, 8 in `acceptSyncTransaction`, and 20 in 13
others, one of which is the prefilter mutant. In the functions that slice 3
changed, the only other effect is in `getOrderedKeys`: the mutant that takes
the single-term index path for a multi-term order (`orderBy.length === 1` to
`true`) does 1.010 times the work in `cursor.local-order-fixed`, which
declares no bound. `currentStateAsChanges` has no such mutant.

This experiment is a measurement. A file-wide fake `performance.now` stops
the framework's shrink budget for every property of the file, and the 65
other kills are outside the functions that slice 3 changed, so neither the
clock nor the bound is on this branch.

## Review fixes (2026-12-09)

A review of `752bd4d40` confirmed six defects against adopted laws. Each was
fixed oracle first: oracle commit `60868b9b0` (strengthened in `02e58c136`
and `e77c4e272`), then production commits `c15ded3b6`, `ef668a05c`,
`48cd3635d` and `cbd830c8c`. The gap checks then led to `8b3c522f6`,
`4ba2d9975` and `93b27447a` (see "Gap runs"). RED is the oracle commit on the production of `752bd4d40`: 41
units of the four extended properties fail, and every other unit of
`comparison-oracle.property.test.ts` and `cursor-oracle.property.test.ts`
passes (`pnpm --filter @tanstack/db exec vitest run
tests/comparison-oracle.property.test.ts tests/cursor-oracle.property.test.ts`).
GREEN is the same command at `cbd830c8c`: 809 units
pass (534 and 275). Each mutant below puts the original code back on top of
the fix; the A1 mutants are also the RED of the strengthened driver of
`02e58c136`.

| Finding | Law and authority | RED on `752bd4d40` | Fix | Mutant |
| --- | --- | --- | --- | --- |
| A1: an index keeps a key whose removal read throws | `cursor.failed-index-removal` (new): a snapshot that reads an index returns only visible rows with their visible values, the index's `keyCount` is the number of visible rows, and each failed removal read warns once. Authority: the snapshot contract of `cursor.indexed-snapshot`, `IndexInterface.keyCount`, and `warnRemovalFailure` with warning 216, which let the removal go on | all 4 constructed histories and both generated campaigns: the indexed WHERE and the ordered snapshots return key 15 with no row | `BTreeIndex.remove` takes the value from the group that holds the key; `BasicIndex.remove` drops the key from the sorted value that holds it | the original `return` in either index: 7 units fail under `visible rows only`, first at the WHERE snapshot |
| A2: an index compares array elements in the scan scope | `comparison.index-only-order`, its grammar widened inside its domain to one-element arrays (states "two values without a scan order inside arrays", "two copies of one content inside arrays") | arrays of PlainMonthDay values and calendar Durations throw; arrays of equal bytes order by identity | the array recursion passes `index` | dropping `index` from the recursion: 23 units fail under `index-only order` |
| A3 and A7: `function` sorts inside the numeric class | `comparison.total-order` (new): the signs of three values of any kinds form one total preorder in both scopes. Authority: this owner's transitivity and antisymmetry laws over one option set, ECMA-262 SortCompare's consistent comparator, and an index's total comparator | `true < f`, `f < 0`, `0 < true` in both scopes | `typeClass` maps bigint, boolean and number to one class name, compared once; the regex and the string concatenation are gone | the `typeof`-name order with the numeric regex: 4 units fail under `total order` |
| A4: a later cursor page misses a tie of another numeric type | `comparison.mixed-kind-order.limited-snapshot`, its driver extended with a later page from the last row's value (state "a bounded read that ends inside a group of tied rows"); its limits no longer exclude later pages | the page after `2` never loads `2n`, and the random campaign found `Date(-2)` beside `-2n` | the boundary ties come from the index's comparator group, `index.rangeQuery({ from: v, to: v })`, instead of `eq` | the `eq` tie load: 4 units fail under `mixed-kind order` |
| A6: a zero limit scans and sorts every row | work only; `cursor.filtered-bounded-scan-host` reads `limit: 0` in every history under the framework's work bound | none: the answer was right | `getOrderedKeys` returns `[]` for a limit of zero or less after the `optimizedOnly` check, and a scan keeps `limit ?? Infinity` rows | see the gap runs below |

A1 is superseded on 2026-12-11: see "Warning 216 removed: decided
(2026-12-11)" below. A removal whose read throws now throws that error, the
property `cursor.failed-index-removal` is retired, and the fix of
`c15ded3b6` is gone with the warning. The row above is kept as it was.

### A4 through a public live query

The reviewer's history reproduces. A source of numbers `0, 4, 0, 1, 4` has
an index admitted while the column holds numbers only (manual `BTreeIndex`,
manual `BasicIndex`, or `autoIndex: 'eager'`). A live query orders it
ascending with `limit(3)` and moves its window to `{ offset: 1, limit: 2 }`.
Two sync updates write `3n` and `4n`, the window moves to the same place
again, and then to `{ offset: 4, limit: 1 }`: the window is empty where a
row of value `4` is owed. With numbers in the updates it holds `r4:4`. The
same holds descending. A row that arrives by the change stream reaches the
top-k operator directly, so only rows that the loader must read from the
index after the boundary can be lost. The probe is not committed; the
limited-snapshot driver holds the law.

### Cleanups

- B1, the Temporal branch as `if (temporal && !index) return
  compareTemporalValues(a, b)` before the kind compare: not applied. The
  minified module grows from 3438 to 3451 bytes (1481 to 1485 gzip).
- B2, `limit && limit > 0` for `limit! > 0`: not applied as proposed, +3
  bytes minified (+2 gzip). `4ba2d9975` removed the `keep` assertions
  anyway: `const keep = limit ?? Infinity` after the early return. One
  `limit! <= 0` remains, which costs no shipped byte.
- B3, `if (scanStoredRows && prefilter)`: not applied, +3 bytes minified
  (+2 gzip).
- B4 and B6: the bounded-scan comment states the zero and unbounded cases,
  the `getOrderedKeys` JSDoc documents `optimizedOnly`, `scanRows` and the
  `undefined` result, and the comparator's doc says that `opts.nulls` places
  null and undefined.

### Hot paths

Nothing runs before the numbers-only fast path of `ascComparator`. After it
and the nullish test, every comparison calls `typeClass` on both values in
place of `typeof`: one more comparison against `boolean` and `number` for
each. A cross-kind comparison no longer builds a string and runs a regex on
it, and two values of one class take one `<` and one `>` test, as before. The bounded selection loop, `entriesPassing`
and the keyed loop of `collect` are unchanged. `getOrderedKeys` adds one
`limit === 0` test per unindexed ordered snapshot. The index removal search
runs only after a removal read throws.

### Code weight

`pnpm size:compare --files` against `191f411cd`, at `4ba2d9975`: `app` eager
251787 → 251195 (−592 raw), 82866 → 82660 (−206 gzip), 73622 → 73595 (−27
brotli); before these fixes it was −479 raw and −175 gzip. In the package
bundle `utils/comparison.js` is −126, `collection/change-events.js` −35 and
`collection/subscription.js` −241 bytes minified against the base;
`indexes/btree-index.js` grows by 62 and `indexes/basic-index.js` by 105,
which is the removal search (`93b27447a` then drops its guard), and neither
index is in the `app` scenario.

### Gap runs

Seed 24910003, the eight owners of `vitest.index-scans.config.ts`, on Classic
Arca. Keys are compared with the baseline runs at `752bd4d40`.

- `--source src/utils/comparison.ts,src/collection/change-events.ts`:
  baseline run `1a05d68c64d2` (449 mutants, 65 gaps); final run
  `229a2e17ec95` at `93b27447a` (459 mutants, 394 killed, 2 crashed, 65
  gaps). Of 428 shared keys none that was killed before survives; all 31
  new keys are killed. No gap is left in `ascComparator` (109 mutants),
  `typeClass` (4), `getOrderedKeys` (51), `currentStateAsChanges` (33),
  `collect`, `scanRows`, `accept`, `makeComparator` or `descComparator`.
  The 65 gaps are in functions that these fixes did not change.
  An intermediate run (`844218142f73`, at `cbd830c8c`) found two gaps in
  changed functions, which led to two commits. `aType < bType` under
  `aType !== bType` could not be told from `<=`: `8b3c522f6` uses two
  one-sided tests. The `limit! > 0` test of `keep` was reachable only by
  limits where `>` and `>=` agree once a zero limit returns early, which
  moved the work-bound kill of the old key
  (`getOrderedKeys:binary-swap:const keep = …`) to the early return:
  `4ba2d9975` makes the return cover every limit below one and keeps
  `limit ?? Infinity` rows.
- `--source src/indexes/btree-index.ts,src/indexes/basic-index.ts,src/collection/subscription.ts`:
  baseline run `0b63be55f111` at `752bd4d40` (1547 mutants, 1080 gaps);
  final run `3204b9a9f5c1` at `93b27447a` (1552 mutants, 475 killed, 1072
  gaps). Of 1535 shared keys none that was killed before survives, and 8
  more are killed. `BasicIndex.remove` has no gap (2 before: the warning
  and the key count, now observed by `e77c4e272`; `93b27447a` removed the
  `at >= 0` guard that decided nothing).
  Both runs are provisional: with `btree-index.ts` instrumented, the
  BTreeIndex-backed owners fail at baseline (126 blocked units at
  `752bd4d40`, 136 at `93b27447a`: `cursor.indexed-snapshot`,
  `reverse-index.reads`, the BTreeIndex WHERE publication and index-update
  properties, and the BTreeIndex units of `cursor.failed-index-removal`).
  The six mutants of the new lines of `BTreeIndex.remove` (keys
  `src/indexes/btree-index.ts#BTreeIndex.remove:…` for
  `warnRemovalFailure(key, error)` → `;`, `this.valueMap.values()` →
  `undefined`, `group.keys.has(key)` → `true`, `false`, `undefined`, and
  `group.keys.get(key)` → `undefined`) are therefore judged only by a
  `determinism` unit, and the report calls them `not-judged`
  (`--only indexes/btree-index.ts:M32`, run `816be58cd4e5`, the same).
  Run directly, without the gap runner's instrumentation, each of the five
  that can run fails 8 units of `cursor.failed-index-removal` under its law
  (`pnpm --filter @tanstack/db exec vitest run
  tests/cursor-oracle.property.test.ts -t failed-index-removal` with the
  mutant applied); `values()` → `undefined` throws a TypeError out of the
  sync write. This is a gap-runner problem with this source set, which
  predates these fixes; it is reported here, not closed.
  (Superseded on 2026-12-11: the lines these six mutants changed are
  gone, with `warnRemovalFailure`; see "Warning 216 removed: decided
  (2026-12-11)".)
- `CollectionSubscription.requestLimitedSnapshot` alone, with its 17
  owners (the eight above and the nine oracle files that own
  `src/collection/subscription.ts`), `--source src/collection/subscription.ts
  --only <its mutants>`: run `25a655c2aa36` at `752bd4d40` (107 mutants, 61
  killed, 46 gaps) and run `0c3c8e40639f` at `93b27447a` (103 mutants, 58
  killed, 45 gaps). Both are provisional: two owner files fail outside their
  tests in the runner (`Digest already called`). Of 95 shared keys none that
  was killed before survives; 7 of the 8 new keys, in the rewritten tie
  load, are killed. The 44 gaps that the two runs share predate these
  fixes. One new key survives (`not-observed`): `hasMinValue` → `true` on
  the tie load. Without a cursor the mutant reads the index's nullish
  group and then the rows after it, which is the first page whenever nulls
  sort first. It differs only for an index with nulls last that holds null
  rows, and no owner reads such a first page; the old `eq` form of the
  branch was killed by nulls-first histories. It stays open: the history
  that kills it is a first `requestLimitedSnapshot` page, without a cursor,
  from an index with `nulls: 'last'` over rows with null values.

### A decision for the maintainer

`4ba2d9975` defines a negative limit. The query builder refuses one, but
`currentStateAsChanges({ orderBy, limit: -1 })` is reachable directly. An
unindexed read used to sort every row and drop the last one
(`slice(0, -1)`); it now returns `[]`, as a zero limit does. An indexed read
already returned `[]` (`takeFromStart(-1)`). If a negative limit should
throw instead, that is a change to this early return.

### Why the gap runner fails these owners at baseline (2026-12-09)

Both provisional baselines above come from two defects of the gap runner
in `@tanstack/oracles` (the pin of `752bd4d40`, `b3dbde0`). Neither is in an
owner, a driver, or a Vitest or gap config of this repository. The
upstream issues already existed: the optional-chain defect is
TanStack/oracles#309 and the digest defect is TanStack/oracles#188. Both
now carry a comment with the TanStack DB reproductions below.

**A `value-undefined` site breaks an optional chain.** `addToBucket` adds a
key to a group with `group.buckets?.get(exact)!.add(key)`. The runner does
not make a call a `value-undefined` site when the call is the object of a
property access, but the `!` between the call and `.add` hides that
access. The call is wrapped in the switch helper, and the wrapper ends the
optional chain:

```ts
// emitted for line 54, with no mutant active
G.m(11) || G.v(G.m(12) ? void 0 : G.chain(13, group.buckets)?.get(exact))!.add(key)
```

Without `buckets`, the source short-circuits to `undefined`; the
instrumented copy calls `undefined.add(key)` and throws a TypeError. Every
second key of a value that has no buckets takes this path, so each
BTreeIndex owner fails with no mutant active. With only that wrapper taken
out of the runner's own instrumented copy (`instrument()` from
`oracle-gaps/schemata.mjs`, a switch that evaluates the original code), the
BTreeIndex units pass: `reverse-index-oracle.property.test.ts` 29 of 41
units fail with the wrapper and 41 of 41 pass without it, and
`index-update-oracle.property.test.ts` 22 of 512 fail with it and 512 pass
without it. The smallest reproduction, run `bf5302a32693`:

```ts
// src/x.ts
export function addTo(groups: { buckets?: Map<string, Set<string>> }, key: string): number {
  groups.buckets?.get(key)!.add(key)
  return 1
}
// tests/x-oracle.test.ts: an oracleProperty that owns src/x.ts#addTo,
// calls addTo({}, key) and expects 1. It passes under Vitest; under
// oracle-gaps every unit fails at baseline with
// "Cannot read properties of undefined (reading 'add')".
```

Without the `!` (`groups.buckets?.get(key).add(key)`), the call is no site
and the chain is kept. The fix belongs in the `value-undefined` site rule:
it should see through a non-null expression (and parentheses) to the
property access, and it should never wrap a link of an optional chain that
a later link continues.

**An `expect` in `afterAll` throws "Digest already called".**
`capture-setup.mjs` digests the test's assertion hash in `finishTest` and
creates the next one in the next `beforeEach`. A matcher that runs after
the file's last test, such as an `expect` in `afterAll`, calls
`digest.update` on the finished hash, and Node throws `Digest already
called`. The matcher hook's `catch` calls `digest.update` again, so the
error escapes and the file fails outside its tests. The two owners of
`src/collection/subscription.ts` that do this are
`source-health-oracle.test.ts` (`assertHealthReach` in `afterAll`) and
`collection-subscription-lifecycle-history-oracle.property.test.ts` (two
reach checks in `afterAll`). The smallest reproduction, run
`3efa46db2b8e`, is one `oracleProperty` and:

```ts
afterAll(() => {
  expect(1).toBe(1)
})
// oracle-gaps: baseline fail tests/x-oracle.test.ts: failed outside its
// tests: ` Digest already called `
```

The fix is to record a matcher outside a test in its own hash, or not at
all, and to make the hook's `catch` not touch the digest.

**What judges the six `BTreeIndex.remove` mutants today.** No gap report
does: while the runner's baseline fails, they stay `not-judged`, and the
gaps stay open. Under the runner's own instrumented copy with the line-54
wrapper taken out and each mutant switched on in turn, the
`cursor.failed-index-removal` units fail: `warnRemovalFailure(key, error)`
→ `;` (M29), `group.keys.has(key)` → `true` (M31), `false` (M32) and
`undefined` (M33), and `group.keys.get(key)` → `undefined` (M34) each fail
8 units under `visible rows only`; `this.valueMap.values()` → `undefined`
(M30) fails 10 units with a TypeError out of the sync write. With no mutant
switched on, all 21 units pass. This is the same judgment the gap report
would make once the runner is fixed, but it is not a gap-report kill.
(Superseded on 2026-12-11: the code these mutants changed was removed;
see "Warning 216 removed: decided (2026-12-11)".)

### A sync update whose old row throws: a law question (2026-12-09)

A probe (not committed) inserts rows 1 (rank 3, from a getter) and 2
(rank 3), creates a `BTreeIndex` on `meta.rank`, makes row 1's getter
throw, and syncs `update { key: 1, meta: { rank: 4 } }`:

```text
indexed: commit() throws "row 1 is gone"; status ready; size 2;
  get(1).meta.rank 4; no change event, then or later;
  where eq(rank, 3) → [[1, 4], [2, 3]]; where eq(rank, 4) → []
  a later sync insert of key 3 commits and publishes; the two eq reads
  are the same after it; keyCount 3
unindexed: the same throw, value and missing event;
  eq(rank, 3) → [[2, 3]]; eq(rank, 4) → [[1, 4]]
optimistic: collection.update(1, d => { d.meta = { rank: 4 } }) throws
  "row 1 is gone" from the draft before any state changes
```

`sameRowValue` runs after `syncedData` and the optimistic overlay have
changed and before `updateIndexes`, the size, the events, and the receipts.
So the throw leaves more than the index behind: subscribers never receive
the update, and the commit returns no receipt. The optimistic path fails
before it changes state, so it does not reach the defect.

The snapshot law of `cursor.failed-index-removal` is broken in the indexed
case under any outcome that keeps the index and the visible rows together.
But no adopted law says which outcome is owed, and each choice needs a law
that does not exist yet:

1. The update applies and publishes, as a removal does after warning 216:
   the comparison reports a row it cannot read as changed, and
   `BTreeIndex.update` already falls back to remove and add. This makes a
   throwing comparison a valid edge case, which no law states.
2. The commit throws to the sync caller and changes nothing. Then the new
   visible values must be computed and compared before `syncedData`
   changes, which is a restructure of `commitNextPendingTransactionBatch`,
   and the throwing row stays visible.
3. The Collection fails (`status: error`) at the boundary, as an invariant
   violation. This treats a throwing row value as a contract breach, while
   the index layer treats the same read of a removed row as valid.

The outcome belongs to the oracles that own `src/collection/state.ts`'s
sync publication (`collection-subscription-lifecycle-publication-oracle`
and `optimistic-history-oracle`), not to this slice. Once a decision names
the outcome, `cursor.failed-index-removal` can take an update dimension
whose snapshot law holds under it. Until then, neither an oracle nor
production changes for it.

### A sync update whose old row throws: decided (2026-12-10)

Superseded on 2026-12-11: see "Unreadable sync rows: decided (2026-12-11)"
below. The text of this section is kept as it was.

Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-10 ("ok warn"):
when a read fails on a value that is being thrown away, the code goes on
with a warning; when a read fails on a value that must still be read, it
throws. That is outcome 1 above. A sync update whose old value throws on a
read applies the new value, publishes the update (the old value could not
be compared, so the row counts as changed), keeps every index in agreement
with the visible rows, returns its receipt, leaves the Collection `ready`,
and warns once for each failed read.

The oracle came first (`192b97af6`). `cursor.failed-index-removal` takes an
update dimension: sync updates of other rows, to a new plain value, without
an index or in a manual or eager `BTreeIndex` or `BasicIndex`, alone or in
one sync transaction with another row's update. Its law statement now
covers a row that a sync update replaces, and it owns `BTreeIndex.update`
and `BasicIndex.update`. The new `cursor.failed-update-publication` shares
its grammar, model and driver. It judges each write's return (`true` for a
sync commit), the changes a subscriber of every change receives (a delete
for each delete, an update with the new rank for each updated row whose old
value throws or whose rank changes, nothing for a readable row whose rank
stays), the status, and the warning count. It owns
`CollectionStateManager.commitNextPendingTransactionBatch`. The warnings
owed are one for each failed comparison (warning 266) and one more for each
index that drops the old entry (warning 216).

- **Reach.** Nine update states, each with a constructed history that both
  campaigns run: an update whose old row throws without an index, in a
  BTreeIndex, in a BasicIndex, in an eager index, in a manual index, in one
  batch with another row's update, one that keeps its rank, one that changes
  whether the row passes WHERE, and a readable row's update that keeps its
  rank. Five constructions enter them. A state counts only when each read
  that the model expects to throw did throw (the driver counts throws by
  key).
- **RED** on `192b97af6` with the parent's `state.ts`:
  `TANSTACK_DB_ORACLE_SEED=24910003 vitest run
  tests/cursor-oracle.property.test.ts` fails 38 of 427 units, all in the
  two properties, and every other unit of the file passes. Under
  `published as changed` the commit returns `threw Error: row 0 is gone` and
  publishes nothing (shrunk: one fragile row 13 of rank 0, updated to rank
  0); under `visible rows only` the index observation shows no warning where
  two are owed. The calibrations of the publication property fail in the
  clean run there, as they must when the clean history is red.
- **Fix** (`7a43b3ad9`). `syncedRowChanged` in `src/collection/state.ts`
  wraps the row comparison of `commitNextPendingTransactionBatch`: a throw
  warns (coded warning 266, in `docs/errors.md`) and counts the row as
  changed. The indexes already drop an entry by key when the old value's
  read throws (`BTreeIndex.update` and `BasicIndex.update` fall back to
  `remove`, which warns 216 since `c15ded3b6`), so no index code changes.
  Warning 216's text names an index removal, so the comparison has its own
  code.
- **GREEN.** The same command passes 427 of 427 units.
- **Mutants.** Each fails 36 to 38 units: the catch returning `false` (the
  update of a throwing row that keeps its rank is not published, and the
  index keeps the old entry), the catch without its warning (the warning
  count, under both laws), the original unguarded `!sameRowValue(...)`
  (the RED above), and a comparison that always reports a change (a
  readable row that keeps its rank publishes, and no comparison warning).
- **Calibrations.** Five for `published as changed` (a dropped update, an
  extra update of the readable row, a commit that throws, a failed status,
  a dropped warning) and one more for `visible rows only` (WHERE returns the
  updated row under its old rank) fail their laws.

Limits. A new value whose nested read throws is not generated, and the
code does not yet keep the decision for it: the comparison cannot tell
which value threw, so without an index such a commit returns `true`,
publishes the update and warns (warning 266), where the decision owes a
throw. With an index, the index's read of the new value crashes the
Collection and the commit throws. A probe (not committed) showed both. A
top-level field of either value is read by the sync merge, so a throwing
one throws out of `write` or `commit`, and a single update leaves the
visible row as it was. A filtered subscriber, a truncate, a reload and a
persisting optimistic transaction are not generated.

### Unreadable sync rows: decided (2026-12-11)

Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-11, superseding the
"ok warn" decision of 2026-12-10: "for weird errors that are bugs in sync
sources we should either do nothing in core & just enforce proper behavior
using the adapter conformance oracles or if it's cheap to detect, throw
errors." The maintainer then chose to remove the old-value warning too. So:

1. The old row of a sync update throws on a read: core does nothing.
   `syncedRowChanged` and warning 266 are gone (`7eff8da14`), and the
   comparison is the unguarded `!sameRowValue(...)` of `3518567a8`. Warning
   266 leaves `docs/errors.md` and the error-site fixture; it was never
   released. Warning 216 (`warnRemovalFailure`, on main) stays.
   (Superseded the same day: warning 216 is removed too; see "Warning 216
   removed: decided (2026-12-11)".)
2. A new value's nested read throws: core does nothing. With an index the
   commit still crashes the Collection; without one the update publishes.
3. A top-level field that throws in `write` is cheap to detect, so `write`
   throws and holds nothing (law below).
4. Every row value an adapter writes can be read in full, and stays
   readable while the Collection holds it: the conformance law ROW-READ
   (below).

**Retired from the core grammar** (`265354052`). The update dimension of
`cursor.failed-index-removal` and the whole of
`cursor.failed-update-publication` generated sync updates whose old row
throws, which are now outside core's contract. `cursor-oracle.property.test.ts`,
`oracle-config.ts` and `oracle-replay-manifest.ts` are again exactly as at
`3518567a8`: every law, statement, declared state, budget and calibration of
that commit is back, and the file passes 374 units with
`TANSTACK_DB_ORACLE_SEED=24910003` on `8e92cc8cf` and on the branch. A
search of every oracle file for throwing getters and revoked Proxies finds
no other core oracle that generates sync updates of unreadable rows. Two
others write unreadable rows in another way (next paragraph), and
`pooled-live-query-oracle.property.test.ts` puts a throwing nested getter in
`initialData`, which the application writes, not a sync source.

**Not retired, for the maintainer.** The kept delete dimension of
`cursor.failed-index-removal` writes its fragile rows through the sync
source, and a fragile row's `meta.rank` throws from the moment the driver
removes it, before the sync delete or the optimistic delete applies, while
the Collection still holds the row. Under ROW-READ that row is unreadable
while held, so the dimension is outside core's contract by the same
decision. It judges warning 216 and the drop by key (`c15ded3b6`), and
warning 216 is on main, so it stays until the maintainer decides.
(Superseded the same day: the maintainer decided, and the dimension is
retired with the whole property; see "Warning 216 removed: decided
(2026-12-11)".)
`cursor.throwing-order-read` (decision of 2026-12-09: a snapshot whose
`orderBy` read throws throws that error) also writes synced rows whose
nested getter always throws, beside optimistic ones; it is unchanged too.

**The refused write: law.** `db-client-hydration.refused-sync-write`, beside
`db-client-hydration.sync-write-admission`, owns
`src/collection/sync.ts#write`. For every history of readable sync writes,
refused writes (a partial update whose top-level `rank` getter throws),
commits, readable retries and one optimistic transaction on key 0 that
rolls back or persists and holds the sync commits, each refused write
throws its read's error, and every other call behaves as if it never
happened. Writes return. A commit returns `true`, or a receipt that
resolves once the hold settles (`SyncAppliedReceipt` is
`true | Promise<void>`). The optimistic calls return and a persisted
transaction resolves. The rows and a subscriber's view built from its
change events equal the readable writes folded in commit order under the
optimistic row. The source's `metadata.row.get` returns only the readable
writes' metadata, and the Collection stays `ready`.

What the throw leaves, read from the code. `write` runs `getKey`, the key
assertion, the duplicate check and the reuse check before it builds the
operation; none of these keeps anything. On `8e92cc8cf` it then pushed the
operation into the open transaction and staged it: the merge spread in
`applyPendingSyncOperation` threw after the push, so the operation stayed
queued, and the automatic metadata write after the stage did not run. The
throw left no metadata, and the queued projection was unchanged, because
the spread threw before `projection.states.set`. `739e8baa4` stages first:
the stage throws before `operations.push` and before the metadata write,
so the write holds nothing. The open transaction stays open with its
earlier writes, which apply at its commit, as after a duplicate-key insert,
which also throws before the push.

- **Reach.** Six states, each with its own construction, in the fixed-seed
  and the random campaign (5 of 5 bases each), and generated histories also
  enter five of them (seed 24910003: earlier readable write 10, metadata 13,
  absent key 5, rollback 3, retry 2; the persisting hold only by
  construction). A state counts only when each refused write threw.
- **RED** on `87d7bf7f6`, whose `sync.ts` is `8e92cc8cf`'s (`state.ts` there
  differs only by the removed warning), and again with `8e92cc8cf`'s
  `sync.ts` and `state.ts` both: `TANSTACK_DB_ORACLE_SEED=24910003 vitest run
  tests/db-client-hydration-authority-oracle.test.ts` fails 15 of 167 units,
  all in the new property (every construction and the generated unit in both
  campaigns, and the three calibrations, whose clean run is red); the other
  152 pass. Each counterexample shrinks to one refused write of key 0 and the
  closing commit: the commit returns `threw row 0 cannot be read` where `true`
  is owed.
- **GREEN** at `739e8baa4`: the same command passes 167 of 167.
- **Mutants** (each applied on top of the fix, same command): the original
  order, push before stage (the RED above, 15 units); the metadata write
  moved before the stage (9 units: the source reads `{ refused: … }` for a
  refused write that carries metadata); a stage whose throw is swallowed so
  `write` returns (15 units: the refused write returns where it owes a
  throw). Two of them are also authored mutants of the gap runs below.
- **Calibrations.** A commit that throws, an earlier write that changes the
  row without an event, and a driver whose open transaction holds the
  refused write as a readable insert each fail the law.
- **Limits.** One Collection in partial row update mode, keys 0 to 4, at
  most twelve generated steps, one optimistic transaction at a time on key 0
  (which no sync write deletes), with optimistic ranks above the synced ones
  so that each optimistic update holds a mutation. A full-mode update or an
  insert whose field throws reads no field in `write`; a nested field that
  throws is not read by `write`, whose merge copies top-level fields, and
  throws only where an index, the row comparison or a subscriber reads it,
  at commit or later; a value that changes after `write` returns. Core does nothing for these, and ROW-READ judges the source. A
  truncate, a nested `begin()`, a reload and a hydration seed are not
  generated.

**ROW-READ: law.** Every row value an adapter writes can be read in full:
every enumerable own field, string or symbol, and every Map and Set entry,
recursively, without a throw, and it stays readable while the Collection
holds it. The walk (`packages/db-adapter-conformance/src/readable-row.ts`)
is conformance code, which production never runs. The shared checker
`checkEagerLiveSourceHistory` reads each row the Collection holds at every
comparison, each published value in its change fold, and the rows when
status becomes `ready`, through the driver's observed view, before any other
observation of that checkpoint. Its violations are `ROW-READ (rows)`,
`ROW-READ (publication)` and `ROW-READ (rows when ready)`. Every receiver
that registers through the shared checker runs it. The law is not part of
law set v18.

- **RED.** A test-only law has no production RED. Its RED is the two new
  reference mutants on the checker before the walk:
  `vitest run tests/reference-adapter-calibration.test.ts -t unreadable`
  with `src/eager-live-source-oracle.ts` of `739e8baa4`. `unreadable-getter` (a
  loaded row holds a nested object whose getter throws) and
  `unreadable-proxy` (a loaded row holds a revoked Proxy) keep every field
  that the other laws read. No history of the 600-candidate seed-2118 search
  rejects either under a readability law; the only law reported is
  `FID-1 (values)`, in histories where a later update makes core's row
  comparison throw on the unreadable old row.
- **GREEN.** With the walk, both searches reject their mutant with
  `ROW-READ (rows)`, and the native calibrations of
  `adapter-conformance.eager-live-source.reference` name the same law.
  Every receiver, at `bc296768b` on warm-pool Arclets, passes with the
  walk in place, with no ROW-READ violation: the reference oracle (994 units)
  and its 50 calibration searches, RxDB (146), Electric (325), Convex (540,
  and its lifecycle receiver 129), PowerSync (106), PowerSync Direct (174),
  TrailBase (272, and the SDK receiver 136), Supabase Node (110), and the
  browser receivers Supabase Chromium (271), Electric cross-adapter (659)
  and TrailBase over browser SQLite persistence (136). The Neon receivers
  are outside the default run because their vendored adapter is expected to
  fail laws: Neon Node fails 19 of 538 units with the walk and 20 without it
  (random-seed units differ from run to run), and Neon Chromium 18 of 413.
  Every failure in these runs names EVID-1 or EVID-2; none names ROW-READ.
  The persisted-demand suites (185 and 24 units) also pass.
- **Limits.** The walk reads the row through each driver's observed view,
  so a mapping that copies the row reads its top-level fields there. A
  top-level getter that throws is read by core itself and comes out of the
  adapter's `write` or `commit` before any checkpoint, so it is no
  calibration of this law: a third mutant of that form threw out of the
  adapter instead. Only the eager live-source suite runs the walk; the
  on-demand, persisted and reload suites do not.

**Gap runs.** Seed 24910003, `--pool forks`, four contexts, the oracles pin
`3091a9e`, each on a warm-pool Arclet. All are provisional for the same reason
as the before-reports: three `virtual-row-fields` owners fail outside their
tests at baseline ("Digest already called", TanStack/oracles#188).

- `CollectionStateManager.commitNextPendingTransactionBatch`, `--source
  src/collection/state.ts --only` the same four shards of 242 mutants as the
  `3518567a8` before-reports (runs `2a13c8056a4d`, `16c342719f06`,
  `8911b3337800`, `de0772e13574`). `state.ts` at the branch is byte for byte
  that of `3518567a8`, so the mutant ids are the same. After: runs
  `c9768dbf635f`, `f0482a0046b6`, `b3a87c316cc2`, `ebdf0b46f30a` at
  `739e8baa4`. All 242 keys are shared: 231 killed before and after, and the
  same 11 survive in both (M578, M582, M620, M627, M630, M666, M688, M689,
  M798, M815, M816). No kill is lost. No line of this function changed
  against `3518567a8`.
- `src/collection/sync.ts#write`, its 36 operator mutants (M133 to M168, the
  same ids before and after): run `3347bf2e9e98` at `3518567a8` and run
  `78802d4f5dc6` at `739e8baa4`, 36 of 36 killed in each. 35 keys are
  shared. The 36th is the field-drop of the whole `write` closure, whose key
  quotes its text, which the reorder changed; it is killed in both. The two
  changed lines are killed: the stage call (M161) by
  `row-metadata-composition.nested`, the push (M164) by
  `collection-cleanup.subscriber-admission`. Two authored mutants, run `a4da138e69ce` at
  `739e8baa4` (`--mutants`, `--only authored:…`), are killed by the new
  law `a refused sync write holds nothing`: `write-push-before-stage`, the
  original order, by "a refused write commits with an earlier readable
  write", and `write-metadata-before-stage` by "a refused write is retried
  in its open transaction". The runner has no operator that reorders two
  statements, so the original defect is judged only as an authored mutant.
- Kills that only the old-value work had, at `8e92cc8cf`: the 11 mutants of
  `syncedRowChanged` (all killed there) went away with the function. The
  comparison's `if` in `commitNextPendingTransactionBatch` quotes the
  comparison in its key, so its mutants have new keys at the branch; all 7
  of them are killed. The 8e92cc8cf reports covered another subset of the
  function's mutants, so no other key comparison with them is meaningful.

**Code weight.** `pnpm size:compare --packages db`, against the merge-base
with origin/main (`16ce7c0e5`): db 110820 → 110648 gzip (−172), −123 Brotli;
`app` eager 82866 → 82686 gzip (−180), 73622 → 73494 Brotli (−128). Against
`8e92cc8cf` (`--base 8e92cc8cf --exact-base`): db 110702 → 110648 gzip (−54),
+4 Brotli; `app` eager 82724 → 82686 gzip (−38), 73671 → 73494 Brotli
(−177), 251379 → 251230 raw (−149). The production diff against `8e92cc8cf`
removes `syncedRowChanged` and moves one existing statement in `write`; the
+4 Brotli bytes of the package bundle come from compressing the smaller
output, with no new code.

### Warning 216 removed: decided (2026-12-11)

Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-11, the rule of
"Unreadable sync rows: decided" above: "for weird errors that are bugs in
sync sources we should either do nothing in core & just enforce proper
behavior using the adapter conformance oracles or if it's cheap to detect,
throw errors." For warning 216 (`warnRemovalFailure`, on main), the same
day: "change in this PR but let's skip further mutation runs."

So a row that an index cannot read while it removes or updates the row is
outside core's contract, and ROW-READ judges the source that wrote it.
Core does nothing for it: the read's error propagates.

**Removed** (`4251a9177`). `warnRemovalFailure` and warning 216 leave
`src/indexes/base-index.ts`, `docs/errors.md` and
`tests/fixtures/error-site-messages.json`; nothing else emitted or named it.
`BTreeIndex.remove` and `BasicIndex.remove` lose their `catch`: each now
reads the removed row's value once, as `add` does, and a throw leaves the
index unchanged. Gone with the catch are the recovery of `c15ded3b6`, the
search of every BTree group and of every BasicIndex sorted value for the
key, and BasicIndex's drop of the key from `indexedKeys` alone, which is on
main. The two index types were the only callers: no other class extends
`BaseIndex`, and `ReverseIndex` is an `IndexReader` with no write methods.

**Design.** Removal still reads. Dropping a key without a read needs the
key's value: `BTreeIndex` keeps it only inside the group, which a key
cannot find without a search of every group, and `BasicIndex` does not keep
it at all. Either way needs a scan per removal or a new map from key to
value, which is new state. Letting the throw propagate deletes the most
code and every branch of the old path.

**Update.** `BTreeIndex.update` and `BasicIndex.update` are unchanged.
When a read throws they fall back to `remove` and then `add`. A failed read
of the old row now throws from `remove`, before the index changes. A
failed read of the new row still removes the old entry and throws error 99
from `add` (`index-update-short-circuit.test.ts` keeps that).
`updateIndexes` crashes the Collection on either throw, as for any failed
index update (`index-update.collection-boundary`).

**Retired** (`a7cf57b60`). `cursor.failed-index-removal` with its law, its
five declared states, its four constructions, its four calibrations, its
budget (`runs: 50`, fixed seed 24910003), its entry in
`staticOracleProperties` and its replay suffix. Its histories wrote synced
rows whose `meta.rank` throws once the driver removes them, while the
Collection still holds them: under ROW-READ such a row is outside core's
contract. Without them the property judged only removals of readable rows,
which the owners below already judge, so nothing of it is left to judge.
The retirement is allowed because the production code that it judged
changed: the warning, the recovery and their mutants are gone. The 21
units that it registered go with it: `cursor-oracle.property.test.ts`
passes 353 units, where it passed 374. The unit test "indexes a key again
after its removal read failed" in `index-update-short-circuit.test.ts`,
which pinned the old recovery, is removed too. `pnpm lint:changed` reports
no removed budget, because it compares with `origin/main`, where the
property never existed. `cursor.throwing-order-read` is unchanged: it is a
throw law, and its read's error propagates.

**The law that is left.** For readable rows, a removal drops exactly the
removed key from a `BTreeIndex` or a `BasicIndex`. These existing owners
judge it, each for both index types:

- `index-update.reference-model` (`index-update-oracle.property.test.ts`):
  direct `remove` in generated put, delete and build histories, against a
  source Map, on key count, membership, equality and range lookups and full
  ordered reads after each action. It owns both index files.
- `collection-state.eager-index-history` and
  `collection-state.eager-index-replacement`
  (`change-event-history-oracle.test.ts`): deletes through a Collection
  with an eager index.
- `where-predicate.publication`
  (`where-predicate-publication-oracle.property.test.ts`): sync deletes
  through a Collection with a manual index, compared at each snapshot.

GREEN at `4251a9177`, `TANSTACK_DB_ORACLE_SEED=24910003`: the three files
pass 512, 753 and 29 units, and `cursor-oracle.property.test.ts` 353. The
whole `pnpm --filter @tanstack/db test:oracles` passes 44800 units in 94
files (on a warm-pool Arclet).

**Mutants** (hand mutants of the new removal code, each on top of
`4251a9177`, same seed): `BTreeIndex.remove` without its
`removeFromBucket` call, and `BasicIndex.remove` without its
`removeFromBucket` call, so the removal skips the key. Each fails 37 units
of `index-update-oracle.property.test.ts` (first under
`index-update.reference-model`: "expected [ 'new' ] to deeply equal []" at
the delete of the required prefix, then `exact-identity`,
`custom-comparator`, `mixed-key-deletion`, `mixed-key-history`,
`temporal-key-owners`, `binary-ownership` and
`rejected-comparator-writes`), 4 of `change-event-history-oracle.test.ts`
(the eager history in both campaigns and both replacement histories) and 5
of `where-predicate.publication` (both campaigns and three calibrations
whose clean run fails).

**Gap runs: waived.** The maintainer's "let's skip further mutation runs"
is the allowance for the gaps of the changed functions,
`BTreeIndex.remove` and `BasicIndex.remove`, and for the deleted
`warnRemovalFailure`. No gap report was run for this change.

**Code weight.** `pnpm size:compare --packages db` against the merge-base
with origin/main (`16ce7c0e5`): db 110820 → 110577 gzip (−243), −258
Brotli; `app` eager 82866 → 82686 gzip (−180), 73622 → 73494 Brotli
(−128). Against `7256c9663` (`--base 7256c9663 --exact-base --files`): db
110648 → 110577 gzip (−71), −135 Brotli (`base-index.js` −49,
`btree-index.js` −96, `basic-index.js` −160 minified bytes); every
scenario, `app` included, is unchanged, because none of them ships a
`BTreeIndex` or a `BasicIndex`.

**Limits.**

- `cursor.indexed-snapshot` does not kill the `BTreeIndex` mutant: all 353
  units of `cursor-oracle.property.test.ts` pass with it, although its
  histories include an optimistic delete of the index's leader. Why that
  history does not see the stale key was not investigated, so that owner
  is not named above.
- A row that the application writes (an optimistic insert, `initialData`)
  and that becomes unreadable is not a sync-source bug, and ROW-READ does
  not judge it. Core does nothing for it either: its removal now throws and
  crashes the Collection, where on main it warned and kept a stale entry.
  No oracle generates such a row.
- `BasicIndex.update` skips a same-value update only when `indexedKeys`
  holds the key (`8ee783d7a`). That conjunct repaired a key that main's
  failed removal had dropped from `indexedKeys` alone. A failed removal now
  changes nothing, so every path that puts a key in a bucket also puts it
  in `indexedKeys`, and the conjunct may decide nothing. It is not removed
  here: that is a further production change, and its gaps would need the
  mutation runs that were skipped.
- A commit that throws partway can leave `isCommittingSyncTransactions`
  set. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-11: "Leave
  it." In `commitNextPendingTransactionBatch` the flag is reset before
  `updateIndexes` runs, so a removal that throws there does not leave it
  set.

### Open

- The law question above: a sync update whose old row throws on a read.
  Decided and fixed on 2026-12-10, then superseded on 2026-12-11: core does
  nothing, and ROW-READ judges the source. See "Unreadable sync rows:
  decided (2026-12-11)".
- The kept delete dimension of `cursor.failed-index-removal` and the synced
  rows of `cursor.throwing-order-read` write rows that are unreadable while
  the Collection holds them, which the 2026-12-11 decision puts outside
  core's contract. They stay for the maintainer's decision. Decided on
  2026-12-11: `cursor.failed-index-removal` is retired with warning 216,
  and `cursor.throwing-order-read` stays as a throw law; see "Warning 216
  removed: decided (2026-12-11)".
- The `hasMinValue` → `true` survivor of `requestLimitedSnapshot` above.
  Closed on 2026-12-10; see "Second review fixes".
- The six `BTreeIndex.remove` mutants that no gap report judges until the
  runner defects above are fixed upstream. Closed on 2026-12-11: the code
  they changed was removed with warning 216.
- The 37 older gaps in `requestLimitedSnapshot` (24 surviving, 11 blocked
  by owners that fail in the gap runner, 2 timeouts; runs `14c60f10a3aa` and
  `9e4feacd34f2`). This branch changed the function, so the ratchet owes a
  kill or an allowance for each. Maintainer decision (2026-12-10): they stay
  open as a stated limit of this pull request, not closed and not allowed.
  The 11 blocked gaps also wait on TanStack/oracles#188.
- A5 (the SQLite persistence comparator) is closed by the work of #2550:
  subset reads sort with the core comparator, and
  `sqlite-persistence.mixed-kind-order` judges them.


## Second review fixes (2026-12-10)

A review of `f55ec8da5` confirmed one naming finding, five duplications in
the scan oracles, and the open `requestLimitedSnapshot` gap above.

- B7: `CollectionStateManager.entriesPassing` is now `visitEntriesPassing`
  (`5ed73c183`). It visits rows through a callback and returns nothing. The
  name is a method property, which the minifier keeps, so the shipped
  bundles grow by the five added characters at each of the two sites:
  `pnpm size:compare --packages db` against the same baseline gives the db
  package 110627 gzip bytes with the rename and 110618 without it, and
  `app` (eager) 82664 against 82660 gzip bytes (251205 against 251195 raw).
  The record above keeps the old name where it describes the earlier runs.
- B8 to B12 (`df8c55069`): the scan and indexed-snapshot properties of
  `cursor-oracle.property.test.ts` share one reach helper (`requireReach`),
  `carryRequirements` in their resolvers, `constructedReachVerdict` in their
  checks, `scanWhere` and `scanOrderBy` in their drivers, and
  `openScanCollection` for the public Collection. Laws, statements, states,
  budgets and calibrations are unchanged. With `TANSTACK_DB_ORACLE_SEED=24910003`
  the file runs the same 277 units before and after, with the same reach
  counts line for line, and every calibration still fails its law.
- The `hasMinValue` → `true` gap (`91a8c5f21`). `cursor.indexed-snapshot`
  now also reads a subscription's first ordered page without a cursor: the
  reader that `findIndexForField` gives for the rank field, set with
  `setOrderByIndex` on a subscription with the plan's WHERE, then one
  `requestLimitedSnapshot`. The page owes the indexed snapshot's answer,
  and the property owns `requestLimitedSnapshot`. A new declared state,
  "a first subscription page from an index with nulls last holds nullish
  and ranked rows", has a constructed history (five of five bases enter it
  in each campaign) and six generated histories enter it in each campaign.
  Production passes (281 units). With the mutant applied, 18 units fail
  under `index order`: the page starts from the nullish group, so under
  `nulls: 'last'` it holds only the nullish rows, and under `nulls: 'first'`
  it holds the whole nullish group past the limit (the shrunk random
  counterexample is two nullish rows under limit one). A calibration that
  returns only the nullish rows fails the same law. The earlier note was
  too narrow: the mutant differs for any nulls-last first page that holds a
  ranked row, and for a nulls-first page whose nullish group is larger than
  the limit.

The gap runs use the oracles pin of `752bd4d40`, seed 24910003, three or
four contexts, on Arca. All are provisional: the same oracle files fail at
baseline before and after (six of 123 for a whole file, outside the owners
judged here).

- `requestLimitedSnapshot`, `--source src/collection/subscription.ts --only`
  its 122 mutants (its nested closures included): run `14c60f10a3aa` at
  `f55ec8da5` and run `9e4feacd34f2` at `91a8c5f21`, each 85 killed and 37
  gaps. All 122 keys are shared and none that was killed before survives.
  At `f55ec8da5` the mutant was already killed, by
  `ordered-work.eager-indexed-window` (fixed seed 2044, generated campaign,
  law `initial rows`). Neither that oracle nor `subscription.ts` changed
  between `93b27447a` and `f55ec8da5`, so this record does not establish
  why run `0c3c8e40639f` reported a survivor; that run had two owner files
  that failed outside their tests. At `91a8c5f21`, `cursor.indexed-snapshot`
  rejects it first. The 37 gaps (24 survivors, 11 blocked by failing owner
  laws, 2 timeouts) are older than these fixes and stay open in this
  changed function.
- `change-events.ts` and `CollectionStateManager.visitEntriesPassing`,
  `--source src/collection/change-events.ts,src/collection/state.ts --only`
  the 190 mutants of `change-events.ts` and of the renamed method: run
  `37029b7610fb` at `f55ec8da5` and run `2660ec05a739` at `91a8c5f21`, each
  177 killed and 13 gaps. With the old method name mapped to the new, all
  190 keys are shared and none that was killed before survives. The ten
  mutants of `visitEntriesPassing` are killed. The 13 gaps are in
  `createFilterFunctionFromExpression` (2) and `createFilteredCallback`
  (11), which these fixes and this slice did not change.
- The whole files, without `--only`. `--source
  src/collection/change-events.ts,src/collection/state.ts`: run
  `77ddaec250f3` at `f55ec8da5` (1110 mutants, 983 killed, 1 crashed
  production, 127 gaps) and run `13aebe8f6387` at `91a8c5f21` (1110
  mutants, 984 killed, 126 gaps). All 1110 keys are shared with the old
  method name mapped, and none that was killed before survives. The one
  changed outcome is a `commitNextPendingTransactionBatch` mutant that
  crashed production before and is killed after; no changed test owns that
  function's law. `--source src/collection/subscription.ts`: run
  `591cb028533c` at `f55ec8da5` (1159 mutants, 904 killed, 7 crashed, 255
  gaps) and run `3b4a7e3476bd` at `91a8c5f21` (1159 mutants, 903 killed, 8
  crashed, 256 gaps). All 1159 keys are shared. One key that was killed
  before timed out after:
  `handleCollectionCleanup:delete-call:this.setReadyIfIdle()`
  (`collection/subscription.ts:M121`), killed before by
  `indexeddb.pending-history` in 21 s and stopped after at 249 s on a host
  with more jobs than cores. None of its 15 owners is a file these fixes
  changed in a way that could matter: the cursor oracle does not own it,
  and its killing owner does not import `tests/utils.ts`. Run alone at
  `91a8c5f21` (`--only collection/subscription.ts:M121`, run
  `6e26cb7f45d6`, on a host without other jobs), the same history of
  `indexeddb.pending-history` kills it in 52 s, so no kill is lost.
  Three `createTruncateReplayState` mutants timed out before and crashed
  or survived after. A whole-file run spends over an hour after its
  baseline in the runner's `baselineOf` (`classify.mjs`), whose
  `reachedBy` lists are copied on each append; the first whole-file state
  runs ran out of memory there, and the whole-file state runs above use a
  24 GiB heap.


## Third review fixes (2026-12-15)

Maintainer decisions on the CodeRabbit review of `65ec100e4`, 2026-12-15:
CR-30 "we definitely should support that for true cursor pagination", CR-27
"throw", CR-22 "single sort"; CR-15 and CR-29 stay as they are.

### CR-30: a SQLite cursor continuation follows core's order

- **Law:** `sqlite-persistence.cursor-continuation` (new). The request that
  `requestLimitedSnapshot` sends from a first page's boundary owes, from
  `SQLiteCorePersistenceAdapter.loadSubset`, every row that ties the
  boundary on the first clause and the first `limit` rows after it in the
  core mixed-kind order; a boundary that core builds no cursor for (array,
  plain object, Temporal value) owes the offset window. The request reaches
  the adapter as sent or as `toTransportedLoadSubsetOptions` projects it.
  `cursor.sent-boundary` (new, core) owns the cursor that
  `requestLimitedSnapshot` sends: it carries its exact boundary, and
  `whereCurrent` and `whereFrom` denote the tie and the strict suffix. That
  property generates integers, null and undefined only. The predicates
  compare as WHERE does, which agrees with core's order only within one
  kind: for a boundary of `2`, `whereCurrent` misses a `2n` row that core's
  order ties. Across kinds only the boundary states the tie and the suffix.
  The cursor page of `sqlite-persistence.mixed-kind-order` now names a cursor
  without a boundary, as a caller builds one by hand.
- **Design:** `CursorExpressions.boundary` (optional; core sets it on every
  cursor it sends). With it, the adapter reads `where` once and cuts the
  sorted rows by the order's comparator; it never evaluates `whereFrom` or
  `whereCurrent`, so a Temporal value beside a number no longer throws
  (N-04) and `2n` ties `2` (N-01). The coordinator wire admits and projects
  the field. A cursor without a boundary keeps the two predicate reads
  (`sqlite-persistence.mixed-kind-order`, the boolean-arity owner and the
  binding-capacity test require them). Typed adapters (Electric, Supabase,
  Convex) read only the predicates and are unchanged. Request identity
  (`getLoadSubsetDemandKey`) includes the boundary (decision by Kyle
  Mathews, GitHub KyleAMathews, 2026-12-16): a cursor with `boundary: 2`
  and one without a boundary can carry the same predicates, and SQLite
  returns the `2n` tie only for the first, so their keys differ. A cursor
  whose boundary is `undefined` differs from one without a boundary, as
  SQLite's `boundary in cursor` test does. Two boundaries that tie under the
  sorting law but differ in kind (`2` and `2n`) may share a key or not.
  `ir-identity.cursor-boundary` in the IR identity oracle owns the rule.
- **Reach:** nine constructed states of the continuation property (cross
  class twice, numeric tie, Temporal beside a cursor boundary, same kind,
  a limit that cuts the rows after the boundary, a tie on the first page,
  a nullish boundary, a boundary without a cursor, and a numeric tie
  across the wire), each in both campaigns.
- **RED** (`af9cd7d96`, production of `62a0abb1d`): 17 of 104 units of
  `sqlite-mixed-kind-order-oracle.test.ts` failed, all in the new property.
  On 1,000 generated continuations (seed 25500001), 251 failed: 115
  rejected with a TypeError (each with a Temporal value in the column) and
  136 returned a wrong page. `cursor.sent-boundary` without the
  `boundary: minValue` line: 10 of 393 units of the cursor oracle failed,
  all in that property.
- **GREEN:** every owner file of `sqlite-core-adapter.ts` and
  `remote-subset-wire.ts` passes (27 files, 104 of 104 units in the
  mixed-kind file); 0 of the same 1,000 continuations fail.
- **Mutant:** the calibration `pages with the cursor predicates` strips the
  boundary from the sent request, which runs the old two-predicate path on
  the repaired adapter; the check rejects it on the numeric-tie
  construction.
- **Limits:** one first page and one continuation, without a WHERE or
  optimistic rows, with the rows unchanged between the pages, from a
  subscription Collection that holds no row. The ordered loader's tie
  acquisition (`requestSnapshot({ where: whereCurrent })`) still asks with
  WHERE equality, which leaves `2n` beside `2` to the cursor page that
  follows it; no oracle judges that request on SQLite.

### CR-30 gap closure: the filtered continuation and the cursor wire

Gap run `504ee10778a0` (`--diff-base 46e73f0b7`, seed 25500001) killed 36
of 41 mutants on changed lines and left five gaps. Each is closed below.
Run `bd4ea50d0690` judged the five with the extended oracles and unchanged
production; run `8065935bf469` judged the two wire mutants after the new
property was registered; run `11db906cff46` is the final changed-lines run.

- **Law:** `sqlite-persistence.cursor-continuation` (strengthened: the live
  query may have a WHERE, and the request may also reach the adapter frozen
  after `validateRemoteSubsetOptions`; "without a WHERE" left its limits).
  `sqlite-persistence.mixed-kind-order` (domain widened: its window and
  cursor requests may also be projected or validated, citing the wire's
  "complete semantics" and the issue-2034 "read-only input behavior").
  `sqlite-persistence.cursor-wire-admission` (new property in
  `remote-subset-wire-cursor-oracle.test.ts`): both wire calls return for a
  cursor of `whereFrom`, `whereCurrent`, `lastKey` and `boundary`, frozen or
  not, and throw `RemoteSubsetWireValueError` at `options.cursor.<name>` for
  one stray own property; authority `RemoteSubsetWireCursor` and the
  issue-2034 validation law ("the existing accepted domain, exact rejection
  paths, and read-only input behavior"). The two law-domain changes are for
  the maintainer to confirm.
- **Reach** (fixed seed, 50 generated continuations, 100 generated wire
  histories): a WHERE-excluded row before the boundary 11, in its tie 6,
  among the first `limit` rows after it 9; a validated frozen request with a
  boundary 14; a boundary-less cursor across the wire beside a held row 7
  (of 50 order histories); a stray holding undefined 45, a stray named like
  a request field 46, a stray before `whereFrom` 42, a frozen request with a
  boundary 8, an admitted cursor with `lastKey` and `boundary` 9. Each state
  also has a constructed history, entered in both campaigns.
- **Before → after**, per gap:
  1. `sqlite-core-adapter.ts:M1536` (the boundary read without `where`),
     not-distinguished in `504ee10778a0` → killed in `bd4ea50d0690` by
     `cursor-continuation`. Calibration `pages from the boundary without the
     WHERE` fails on `a filtered continuation between excluded rows`.
  2. `sqlite-core-adapter.ts:M1545` (`sign > 0` → `sign >= 0` after
     `sign === 0` returned), not-infected in both earlier runs. Production
     now reads `return sign >= 0 && (sign === 0 || after-- > 0)`, the same
     rows. In `11db906cff46` all six mutants of the line are killed by
     `cursor-continuation`: `&&`↔`||` both ways, `>=` → `>`, `===` → `!==`,
     `after-- > 0` → `>= 0`, and the undefined return. Shipped bytes of the
     esbuild-minified adapter: +3 raw, +2 gzip, −1 Brotli.
  3. `remote-subset-wire.ts:M286` (no `assertAllowedProperties` for the
     cursor), not-distinguished in `504ee10778a0` and `bd4ea50d0690` (the new
     file had not loaded: its property id was not registered) → killed in
     `8065935bf469` by `cursor-wire-admission` on `a stray Boundary holding
     undefined`. Calibration `drops a stray` fails the same law.
  4. `remote-subset-wire.ts:M312` (`boundary.present` → `true`, an own
     `boundary: undefined` on a boundary-less projected cursor),
     not-observed → killed in `bd4ea50d0690` by `mixed-kind-order`, whose
     cursor route now crosses the wire. Calibration `adds an undefined
     boundary across the wire` fails it.
  5. `remote-subset-wire.ts:M315` (`!state.validateOnly` → `true`),
     branch-never-taken → killed in `bd4ea50d0690` by `cursor-continuation`
     and in `8065935bf469` by `cursor-wire-admission`. In validation the
     projected cursor is the caller's, and `projectWireValue` returns the
     caller's value, so the mutant's write is the same value: only a frozen
     cursor shows it, as a TypeError. Calibrations `writes the boundary back
     to a validated cursor` and `writes the boundary back to a frozen cursor`
     fail.
- **Final:** `11db906cff46`, 41 of 41 mutants on changed lines killed, 0
  gaps; the baseline passed in all 23 oracle files (the four
  `sync-metadata-*` oracles left out by a scratch config, as before).
  M1527, M1529, M1547 and M1561 each ran about 20 minutes before the
  runner's backstop.
- **Limits:** the WHERE is one equality on a stored boolean field; a WHERE
  that keeps no row resolves to a continuation without it. Wire calls run
  in this process, without a coordinator. Stray names are identifiers; no
  symbol keys, accessors, several strays or invalid `lastKey` and
  `boundary` values. The ordered loader's tie acquisition is still not
  judged on SQLite.

### CR-27: a collation that deletes a row during a snapshot

- **Law:** `cursor.deleting-order-callback` (new). See the coverage map
  entry of that name. The read throws `CollectionChangedDuringSnapshotError`
  (error 266) when a key it chose has no row.
- **RED** (`c79951d98`): 12 of 377 units of the cursor oracle failed, all
  in the new property; every route returned `{ key, value: undefined }`.
- **GREEN:** the cursor oracle passes `cursor.deleting-order-callback` with
  the throw.
- **Limits:** inserts and updates by a collation are not detected.

### CR-27 after the maintainer's scan change

The maintainer's commit `46e73f0b7` makes the unindexed ordered scan keep
each row's value from the scan, so it no longer reads the returned keys
again. On that head `cursor.deleting-order-callback` failed 7 of 393 units:
a collation that deleted row 0 got row 0 back with its old value. The scan
now checks `collection.has(key)` for each returned row and throws
`CollectionChangedDuringSnapshotError`. The host driver of
`cursor.filtered-bounded-scan-host` gained `has`, which `CollectionLike`
declares. Gap run `d9e22d8d07bd` (`--diff-base 46e73f0b7`, seed 24910015)
left one gap: `change-events.ts:M133`, the returned change without
`type: 'insert'`. The snapshot observation now records a change that is
not an insert with its type, which no owed snapshot holds. Gap run
`c7803c8bc887`, same inputs: 15 of 15 mutants on changed lines killed.

### CR-22: one sort in the SQLite adapter

`applyInMemoryOrderBy` sorted the rows by storage key and then by the
order clauses, two sorts. The key sort scrambled the rows for the clause
sort: a counting collation over rows already in clause order, with keys
unrelated to it, made 999 / 119,911 / 561,327 calls at 1k / 10k / 40k
rows. One sort with the encoded storage key as the last term makes 999 /
9,999 / 39,999. The maintainer's commit `46e73f0b7` made that change, and
it also evaluates each row's clause values once before the sort. A
prototype of the same single sort (gap run `6039512d616c`, changed lines,
seed 25500001) passed in all 27 owner files, and
`sqlite-persistence.mixed-kind-order` killed 11 of its 12 mutants. The
survivor was the key tiebreak `<` made `<=`: every row that the adapter
sorts has its own storage key, so no history reaches two equal keys. No
gap run judged `46e73f0b7` itself. No oracle observes the number of
comparisons; that is a limit, not a law.

The survivor's tiebreak, and its `>` twin, compared two storage keys that
are never equal. `bb602557c` removed that dead branch with a storage-key
sort before the clause sort, which brought back the two sorts and their
collation calls (8,595 / 119,911 / 561,327). The adapter now ranks the
distinct storage keys with the default code-unit sort, which makes no
comparator call, and sorts the rows once in their read order with that
rank as the last term (`a[1] - b[1]`): no relational operator on keys
remains. The same counting collation makes 999 / 9,999 / 39,999 calls.

### Gap runs and code weight

- Core, changed lines of `ordered-snapshots.ts`, `change-events.ts` and
  `errors.ts` (`--diff-base`, seed 24910015): run `260e270cdbc8`, 5 of 5
  mutants killed (the dropped `boundary` by `cursor.sent-boundary`, the
  disabled throw by `cursor.deleting-order-callback`). In every db run of
  this round, seven owner files fail outside their tests in the gap runner
  with "Digest already called" and are left out.
- SQLite, changed lines of `sqlite-core-adapter.ts` and
  `remote-subset-wire.ts` (`--diff-base`, seed 25500001): the baseline
  passed in all 27 owner files; 41 mutants were on changed lines. The run
  did not finish: after its mutant runs the runner stayed in its
  post-baseline classification for over 90 minutes, and was stopped. A
  second run against `bd6440903` (53 mutants, the CR-30 and CR-22 lines)
  passed its baseline again and stopped writing test output for 40
  minutes in the same phase; it was stopped too. The CR-30 lines of the
  adapter and the wire are not judged by a completed gap run.
- The reference adapter conformance oracle passes 997 of 997 units. Its
  package's gap check refuses to start: `persisted-demand-peer-oracle.test.ts`
  owns `../convex-db-collection/src/options.ts#createConvexOptions`, a
  file outside the package, so it ran through Vitest.
- Shipped bytes, esbuild-minified dist files, gzip / Brotli:
  `ordered-snapshots.js` +11 / +14, `change-events.js` +34 / +30,
  `errors.js` +23 / +31, `sqlite-core-adapter.js` +100 / +108 for CR-30, `remote-subset-wire.js` +35 / +36.
  `pnpm size:compare` cannot build its baseline here. The adapter keeps
  the two predicate reads for a cursor without a boundary, which
  `sqlite-persistence.mixed-kind-order`, the boolean-arity owner and the
  binding-capacity test (two SELECTs) require; the boundary path is one
  extra branch.

## Fourth review fixes (2026-12-16)

Maintainer decisions on the CodeRabbit reviews of `62a0abb1d`, `46e73f0b7`,
`456a6592c` and `0e8fe85e0`, 2026-12-16 (the ledger's D1 to D8, "go" on the
recommendations): D1 detect and throw, D2 keep the law, D3, D4 and D6 stated
limits, D5 reject a non-integer limit, D7 the predicate path, D8 the
boundary in the demand key. The two tightened law statements (the scan's
Temporal throw, R2-06/07, and the pending optimistic delete, R2-08) and the
widened SQLite request domains stand as written.

- **D1** (`c2d866596`): `SortedMap` counts the keys that leave its order,
  and the stored-row scan and the index build throw
  `CollectionChangedDuringSnapshotError` when the count moved during the
  read. `cursor.deleting-order-callback` gained a sync writer and a sync
  batch; on the parent commit 6 of 399 units failed, and gap run
  `f27b69364246` killed 8 of 8 mutants on changed lines. Iteration over
  `collection.keys()` is unchanged ([#2608](https://github.com/TanStack/db/issues/2608)).
- **D2:** a delete outside the returned prefix may still throw; the law
  allows the error after any delete, which D1 needs.
- **D3, D4:** stated limits in the coverage map entry of
  `cursor.deleting-order-callback`. Error 266 now names a sync write and a
  `truncate` listener as well as a comparator.
- **D5, D7** (`0cc67e01f`): `sqlite-persistence.limit-admission` and
  `sqlite-persistence.cursor-object-boundary`; on the parent commit 37 of 180
  units failed, all in these two properties.
- **D6:** a stated limit of `sqlite-persistence.cursor-continuation`; the SQL
  prefilter is [#2609](https://github.com/TanStack/db/issues/2609).
- **D8** (`5c9decec9`): `ir-identity.cursor-boundary`; on the parent commit
  12 of 125 units of the identity oracle failed. M26, the key's
  `loadSubsetDemand` tag, is open: only the key's exact text shows it.
- **Branch gaps in the SQLite adapter** (`bb602557c`, `9efc6d5e6`): the
  `rows.length <= 1` fast path is gone, ties order by a storage-key rank in
  the one CR-22 sort (999 / 9,999 / 39,999 collation calls at 1k / 10k / 40k
  rows), and `sqlite-persistence.unbindable-literal` judges that a WHERE
  with a literal SQLite cannot bind rejects before any read, wherever the
  literal sits (authority: the #1997 commit "validate SQLite predicate
  bindings before fallback"). Gap run `68f6d0b0cded` killed 65 of 65
  mutants on the branch's changed lines.

## Fifth review fixes (2026-12-17)

Maintainer decisions, 2026-12-17, after a search for prior decisions on the
three open questions of the fourth round.

- **Limit admission.** The 2026-12-01 window-count decision
  (`packages/db/src/query/live/ARCHITECTURE.md`, "Physical planning and
  work") keeps counts above `Number.MAX_SAFE_INTEGER` valid, and the D5 fix
  broke it. A SQLite-persisted live query with `.orderBy(...).limit(2 ** 53 + 2)`
  or `.limit(2 ** 60)` failed its first load with
  `RemoteSubsetWireValueError` at `818f0f70d`, and read its rows on `main`
  (`3d1dc8f19`). Core also adds the pending optimistic rows to the limit, so
  `.limit(2 ** 63 - 1024)` with 600 pending inserts sends `limit: 2 ** 63`.
  Decision: one rule for a direct call and the wire, for a limit and an
  offset, any finite non-negative integer; a count past the rows reads every
  row. `sqlite-persistence.limit-admission` now draws counts at and past
  2^63, up to `Number.MAX_VALUE`, sends them directly, across the wire and
  validated, judges a window's offset across the wire, and records the
  refused field. On the unchanged code 12 of 197 units of the file failed,
  all in this property (gap run stopped after its baseline). After the
  change, gap run `9e0f3592f18b` killed 80 of 80 mutants on the branch's
  changed lines, 7 of them in `projectNumber`. The unit test that pinned the
  safe-integer cap on the wire (`persisted-subset.test.ts`, "rejects an
  invalid transported subset") is removed; the property judges each of its
  ten cases.
- **`sqlite-persistence.unbindable-literal`:** confirmed as the rule, with
  the fail-fast rule of AGENTS.md as its authority.
- **M26:** an allowance. No law makes a demand key's text stable across
  releases; a changed key misses its persisted coverage and reads from the
  network.

## Sixth review fixes (2026-12-18)

The CodeRabbit review of `ca5fd19df` had 16 items: 13 inline, one
architecture note, one additional comment and one pre-merge warning.
Maintainer decisions, 2026-12-17 and 2026-12-18: keep the eager order-term
evaluation of a SQLite read (R3-06, core parity: a live query evaluates every
order term for every row); a delete that throws inside an ambient `mutate`
is a stated limit (R3-X1); the identical-symbol comparator shortcut is an
implementation choice (R3-11, a stated limit); equal-field calendar Durations
tie in both comparators (R3-12); a cursor boundary whose read throws makes
`getLoadSubsetDemandKey` throw that error (M599).

- **R3-10:** a symbol or function boundary made `getLoadSubsetDemandKey`
  throw `UnhashableQueryIRError`, and core sends both (`buildCursorCurrent`
  builds `eq(expr, value)` for any non-object). `ir-identity.cursor-boundary`
  now generates local and registered symbols, functions, and a boundary whose
  read throws. On the unchanged code 19 of 135 identity units failed. Every
  value that canonicalization refuses as unhashable is now keyed by its
  runtime reference identity; any other error is rethrown.
- **R3-12:** the total-order check now owes 0 for two calendar Durations of
  equal fields, in a scan and in an index. Production already returned 0; the
  authored mutant `calendar-duration-scan-always-throws` and two identity-order
  calibrations fail it.
- **R3-13:** the indexed snapshot driver records the change type, so a
  delete in place of an insert fails `optimized only`.
- **R3-07:** the lexical continuation witness now uses `'1'`, which the old
  predicates drop; `'3'` passed them.
- **R3-08:** `limit-admission` observes the wire's own outcome before the
  adapter reads the request, and owns the wire entry points; the mutant
  `wire-limit-unchecked` survived before and is killed now.
- **R3-09:** `CountingDriver` counts every Collection SELECT when it enters
  the driver, so a SELECT that SQLite refuses still counts; a calibration
  that sends one is rejected now and was accepted before.
- **R3-01 to R3-05:** changeset wording (boundaries that tie share a key;
  arrays of binary values; equal calendar Durations; the plain-object tie;
  the predicate path of a `null` boundary).
- **R3-A1:** the D6 limit, #2609. **R3-PM1:** the scope of slice 3 of #2491.
- **Runs:** db gap runs `399fe2c66f43` (R3-10, 120 of 121 on changed
  lines, M599 open), `2fe1164fbbc2` (R3-12, 114 of 114) and `b49561b34b1f`
  (M599 killed, 7 of 7 on the changed lines of `ir-stable-identity.ts`), with
  all 126 db oracle files passing; authored mutants `e259d9a2fb8f`. SQLite
  gap run `c3e1eca07861`: all 24 oracle files pass, 80 of 80 on changed lines;
  authored mutants `2fabe9c88d81` (before) and `c13e7a5841e6` (after).

## Seventh review fixes (2026-12-18)

The CodeRabbit review of `cdbb672ad` (6414488993) had five items: two inline
and three additional comments. Maintainer decision, 2026-12-18: a
plain-object cursor boundary is keyed by its reference without a read of its
fields, as core's comparator orders it, so the rule that a throwing read
throws covers only the values that the key reads (an array element, or a
comparison operand built from the boundary).

- **R4-01:** two requests with one predicate pair and two separately built
  `{ rank: 1 }` boundaries shared a demand key, although the comparator
  orders the two objects apart. Neighbors that the review did not report:
  `[sym]` built twice and `[-0]` beside `[0]` tie under the comparator but
  had two keys, and an array of a fresh plain object had one. The boundary
  grammar now generates plain objects (built for each request and shared),
  Temporal.PlainDate values, `-0`, one-element arrays, and predicates built
  from a throwing boundary. On the unchanged code 17 of 167 identity units
  failed. A new boundary encoder keys an array element by element and an
  object of the comparator's `Object` kind by reference; comparison operands
  keep the ordering encoder.
- **R4-03:** the throwing getter throws one known error object, and the
  driver records whether the key threw that object; a calibration rejects a
  key that throws a new Error with the same message.
- **R4-05:** symbols, functions and shared objects enter `one reference in
  both requests`; the copy state is kept for values built for each request.
- **R4-02:** the opening example lists `2 ** 60` as an admitted limit.
- **R4-04:** the calibration's SELECT prepares, so SQLite rejects it at
  binding (`BigInt value is too large to bind`); before, it failed at
  prepare with `no such table: rows`.
- **Runs:** db gap runs `a550fe233751` (24 of 24 on the changed lines of
  `ir-stable-identity.ts`, all 126 db oracle files passing) and
  `ce6239329f07` (authored mutants `boundary-keyed-by-value`,
  `array-elements-by-ordering` and `array-by-identity`, all killed).
- **CI follow-up:** a random `ir-identity.demand-fields` unit on CI
  (seed -658432356) spliced a base whose boundary was a plain object built
  for each request into "two requests that differ only in order", so the pair
  also differed in its boundary. The demand-field grammar rebuilds a request
  as its copy, so it now leaves out the per-request plain object, alone or in
  an array; `ir-identity.cursor-boundary` owns it. The demand-field grammar
  had no object boundaries before this round. db gap run `0b93bb0e18fe`:
  24 of 24 on changed lines, all 126 db oracle files pass.

## Eighth review fixes (2026-12-18)

The CodeRabbit review of `f95190546` (6418654385) had four items. Maintainer
decisions, 2026-12-18: a cyclic array boundary throws a clear error, and a
binary boundary follows the scan comparator, which orders binary values by
reference. A search of the repository found no earlier decision on ties
between binary values; the 2026-12-09 decision orders kinds only.

- **R5-01:** `Array(1)` and `[undefined]` tie under the comparator, but
  `.map()` skipped the hole and gave two keys. The encoder reads every
  index.
- **R5-02:** a cyclic array boundary overflowed the stack. The circular
  guard makes the key throw `UnhashableQueryIRError`, and a calibration
  rejects a key that names the array by identity.
- **R5-03:** two separate `Uint8Array([1])` boundaries shared a key, but the
  scan comparator orders them apart. A binary boundary or element is now
  keyed by reference.
- **R5-04:** the unbindable-literal driver closes its database when seeding
  fails, and a seeding error still fails the history.
- **Runs:** on the unchanged code 10 of 184 identity units failed. db gap run
  `d8db0f8ab8f2`: 25 of 25 on the changed lines, all 126 db oracle files
  pass. Authored mutants `array-map-skips-holes`,
  `array-without-circular-guard` and `binary-keyed-by-bytes` are killed
  (`74f064e61f1e`).
  SQLite gap run `2f6e9fb9f506`, with the core rebuilt: all 24 SQLite
  oracle files pass, and 80 of 80 mutants on the changed lines are killed.

## Ninth review fixes (2026-12-18)

The CodeRabbit review of `298d013f5` (6420112909) had one item.

- **R6-01:** the boundary encoder read an array through `Array.from`, which
  follows the array's own `Symbol.iterator`, while the comparator reads
  indexes. `[1]` whose iterator yields `2` keyed like `[2]`, and a
  self-reference behind an empty iterator escaped the circular guard. The
  grammar now generates an array whose iterator yields another number than
  its index holds, and a cyclic array whose iterator yields nothing. On the
  unchanged code 9 of 190 identity units failed. The encoder reads each
  index.
- **Runs:** db gap run `3d127cd7d7ed`: 26 of 26 on the changed lines, all
  126 db oracle files pass. The authored mutant
  `array-read-through-iterator` is killed (`9cbf8acd2150`).

## Tenth review fixes (2026-12-22)

The CodeRabbit review of `b759d19c1` (6452288695) had three items.

- **R8-01:** `test:oracles` omitted
  `tests/query/ir-stable-identity-oracle.test.ts`. CI already ran the file
  in the whole suite. The script now lists it.
- **R8-02:** the coverage map said that the result-type oracle covers an
  `any` argument. It generates none, so the prose now names the ordinary
  type test that checks `RefLeaf<any>`.
- **R8-03:** a parked sync batch whose application throws leaves its
  receipt pending forever, even after `cleanup()`. The same batch applied
  at once makes `commit()` throw. A probe gives the same results on `main`
  (`ca019739b`) and on the merge-base (`876fb8772`), so this branch did not
  cause the hang. The 2026-12-11 decision to throw on an index removal that
  cannot read its previous row adds one more trigger into the same path. No
  adopted law covers an application that throws. Maintainer decision,
  2026-12-22: an allowance for this pull request, with the fix and the law
  question in #2637.
