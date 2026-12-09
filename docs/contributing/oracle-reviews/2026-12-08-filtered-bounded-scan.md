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
- `getOrderedKeys`, 3: a multi-term order with an index on its first term,
  index creation under `autoIndex: 'eager'`, and a throwing getter on the
  order path. Its index-path closure `filterFn` is unchanged; its 6 gaps on
  the parent remain.
- `CollectionStateManager.entriesPassing`, 1: a scan that ignores the
  prefilter returns the same rows. Only work separates it, and every history
  that builds a Collection reads `performance.now()` in `lifecycle.ts`, so the
  gap check judges no work there.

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
  The two open gaps need a law for a Date or a Temporal value beside a value
  of another kind: today a number precedes either, another object orders
  against either by first use, and an index orders a Date as its timestamp.

## Limits

One string order term (a field, or `coalesce` of it), WHERE absent or one or
two equality conjuncts with non-null literals, at most 72 synced rows, at most
three optimistic changes in one open transaction, limits 1 to 3 plus the zero
and unbounded snapshots. No index: indexed traversal and its tie order stay
with the reverse-index and ordered-work owners. The gap selection has seven
owners; a full-package gap run did not finish on the shared host, and six
oracle files fail its instrumented baseline there before any mutant runs.
