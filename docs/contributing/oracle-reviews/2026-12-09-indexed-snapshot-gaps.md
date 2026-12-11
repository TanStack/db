# Indexed snapshots, `optimizedOnly`, and the refused limit, 2026-12-09

Issue [#2491](https://github.com/TanStack/db/issues/2491), slice 3. This
record closes part of "Open gaps in the changed functions" of the
[filtered, bounded scan record](2026-12-08-filtered-bounded-scan.md): the
gaps of `currentStateAsChanges` outside the fallback after the index
optimizer throws, and the gaps of `getOrderedKeys` and of its index-path
filter. Oracle commit `c3109f550`, production commit `cb746edea`.

## The twelve mutants

Lines are those of `packages/db/src/collection/change-events.ts` at
`008d082f8`.

| Line | Mutant | Result |
| ---: | --- | --- |
| 156 | `&&` → `\|\|` in the refusal's build switch | Killed: `cursor.refused-limit-message`, a runtime without `process` |
| 158 | `codedMessage(94)` → `undefined` | Killed: `cursor.refused-limit-message`, a production build |
| 207 | `!options.optimizedOnly` → `true` | Killed: `cursor.indexed-snapshot`, law `optimized only` |
| 305 | `orderBy.length === 1` → `true` | Killed: `cursor.indexed-snapshot`, two order terms over an index on the first |
| 315 | `ensureCollectionIndexForField(...)` removed | Killed: `cursor.indexed-snapshot`, law `optimized only`, eager indexing |
| 335 | `value === undefined` → `false` | Code removed |
| 336 | `return false` → `undefined`, `true` (2) | Code removed |
| 338 | `whereFilter?.(value) ?? true` → `undefined` | Code replaced; its successor is killed |
| 338 | `??` → `&&` | Code removed |
| 338 | `whereFilter?.(value)` → `undefined` | Code replaced; its successor is killed |
| 360 | `readPath(row, path, true)` → `false` | Open: see "Open" |

## Evidence

- **Law.** Three laws, each with an authority that existed before this
  change.
  - *Index order.* A snapshot that an index on its one order field answers
    returns distinct visible rows that pass WHERE, with the order values of
    the ordered prefix. Any other order returns the scan's stable ordered
    prefix. Authority: the `orderBy` and `limit` contract of
    `docs/guides/live-queries.md`, as the mixed index order owner states it
    ("An index is a physical route for an `orderBy` query. It cannot choose a
    different public prefix"). This is a wider reach of an adopted law.
  - *Optimized only.* An `optimizedOnly` snapshot is the same answer when an
    index answers it, and `undefined` when none does. Authority: the callers.
    `CollectionSubscription.requestSnapshot` documents "It can only fail if
    there is no index to fulfill the request and the optimizedOnly option is
    set to true", and its `onUnoptimized` option is "Called when the local
    snapshot must fall back from an index to a scan": the subset demand
    controller reads with `optimizedOnly: true`, and on `undefined` it
    reports the fallback and reads again without it. The WHERE publication
    owner already judges the indexed half. `CurrentStateAsChangesOptions
    .optimizedOnly` itself has no doc comment; a proposed one is
    "Return `undefined` instead of scanning when no index can answer the
    read."
  - *Refused limit message.* A limit without an order is refused with the
    frozen development text in a development build, and with the code line
    of error 94 in a production build. Authority: the error message contract
    (maintainer decisions of 2026-10-07), site 94 of
    `fixtures/error-site-messages.json`, and `docs/errors.md#error-94`. In a
    runtime without `process` the model allows either message: the build
    probe of `src/error-message.ts` states that it "supports unbundled
    browsers", and no document says which message they show.
- **Reach.** `cursor.indexed-snapshot` declares nine states. Each has a
  constructed history that five bases enter in the fixed-seed campaign and
  five in the random campaign. The generated histories entered them as
  follows (fixed seed, random): WHERE rejects the index's leader 14, 11; the
  limit cuts a group of equal ranks 0, 1; an index holds only the first of
  two order terms 0, 2; eager indexing creates the index in the first read
  10, 7; a descending order reads the ascending index 2, 3; an optimistic row
  leads the index 1, 1; an optimistic delete hides its leader 0, 0; no index
  holds a WHERE field 63, 64; no index answers the order 77, 76. A zero is a
  state that only its constructed histories reach.
  `cursor.refused-limit-message` enumerates twelve histories; four enter each
  of its two states.
- **RED.** None is expected: the oracle commit strengthens the oracle over
  production that the laws accept, and the production commit changes no
  behavior. `pnpm --filter @tanstack/db exec vitest run
  tests/cursor-oracle.property.test.ts` passes 188 tests at `c3109f550`
  (135 before) and at `cb746edea`.
- **GREEN.** The same command, and the seven owners of
  `vitest.index-scans.config.ts` with `collection-change-events.test.ts` and
  `collection-indexes.test.ts`: 1,144 tests pass at `cb746edea`.
- **Mutant.** `pnpm gap-report --package packages/db --source
  src/collection/change-events.ts --config vitest.index-scans.config.ts
  --seed 24910003 --contexts 4`, run `565097473531` at `008d082f8` and run
  `fac348b75369` at `cb746edea`:

  | Function | Killed before | Gaps before | Killed after | Gaps after |
  | --- | ---: | ---: | ---: | ---: |
  | `currentStateAsChanges` | 29 | 15 | 32 | 12 |
  | `getOrderedKeys` | 43 | 3 | 48 | 1 |
  | `filterFn` | 4 | 6 | removed | removed |
  | `change-events.ts`, all functions | 159 | 40 | 163 | 29 |

  Of 178 shared keys, none that was killed before survives, and four that
  survived are killed. Fourteen keys are new, in the rewritten index path,
  and all are killed. Twenty-one keys are gone with the code that changed.
  The twelve gaps that remain in `currentStateAsChanges` are the fallback
  after the index optimizer throws. Every kill is on the fixed-seed route.
  Ten calibrations bind a wrong observation to a named history.
- **Limits.** A BTreeIndex on the order field only, manual and ascending or
  created by eager indexing; no index on a WHERE field; a second order term
  on a numeric field only; an undefined `process` global where a browser has
  no binding. The gap selection is the seven owners of
  `vitest.index-scans.config.ts`.

## Removed code

The index path wrapped WHERE in a filter that returned `false` for a key
without a row and `true` without a WHERE. Both are gone: the path passes no
filter without a WHERE, and the row's WHERE otherwise.

- A Collection updates its indexes in the step that changes its visible
  rows, before it publishes. `index-update.exact-identity` owns that law, and
  a failed index update crashes the Collection. So an index returns no key
  without a row. (Correction, 2026-12-09: a removal whose index read throws
  only warned, and both built-in indexes kept the key. The review fixes in
  the [filtered, bounded scan record](2026-12-08-filtered-bounded-scan.md#review-fixes-2026-12-09)
  make the indexes drop it, and `cursor.failed-index-removal` judges it.
  Superseded on 2026-12-11: such a removal now throws its read's error and
  the Collection crashes, and `cursor.failed-index-removal` is retired; see
  [Warning 216 removed](2026-12-08-filtered-bounded-scan.md#warning-216-removed-decided-2026-12-11).) On the code before the change, the mutant that never takes
  the guard passed every history of `cursor.indexed-snapshot`, with optimistic
  inserts, updates and deletes under a manual and an eager index.
- Each index treats a missing filter as "accept"
  (`IndexInterface.takeFromStart(n, filterFn?)`), which is what the default
  returned.

Code weight, from `pnpm size:compare --files` against `191f411cd` before and
after `cb746edea`: `collection/change-events.js` 128 → 96 raw bytes over the
merge-base; `@tanstack/db` +111 → +103 gzip; the typical app (eager) +220 →
+188 raw and +108 → +97 gzip.

## Findings

- **Tie order differs between the scan and the index.** For rows equal on
  every order term, a scan returns the Collection's iteration order: synced
  rows in key order, then optimistic inserts in insertion order. A forward
  index walk returns ascending keys, and a reverse walk returns descending
  keys for non-null values. With a synced row 1 and an optimistic row 0 of
  one rank, `limit: 1` returns row 1 from a scan and row 0 from an index.
  The mixed index order owner calls the tie order unspecified, and the
  reverse index owner states the reader's own, so no authority says which a
  public snapshot owes. `cursor.indexed-snapshot` therefore judges the order
  values and the membership of an indexed snapshot, and not the order of
  rows that tie. Maintainer decision, 2026-12-09: tie order follows
  PostgreSQL and SQLite. Both leave the order of rows that are equal on
  every `ORDER BY` term unspecified, so a scan and an index may differ, and
  a caller that needs one order adds a term that breaks the tie.

## Open

Nothing in `getOrderedKeys`. One gap is inside `currentStateAsChanges`, in
its row scan: line 125 at `2fde06e4b`, `value !== undefined` → `true`, for a
key of a WHERE index lookup that has no row. "Removed code" above gives the
reason that an index returns no such key; the same guard is still in the
scan. The gap run below lists it with the other gaps of the file.

## An order read that throws (2026-12-09)

The gap that this record left open was the order read of `getOrderedKeys`:
no history held a row whose order read throws, so a scan that caught the
error survived. Maintainer decision, 2026-12-09 ("crash-only programming"):
when reading an `orderBy` term throws, the snapshot throws that error. It
does not sort the row as nullish and it does not skip the row. Production
already did this, so the change is `cursor.throwing-order-read` in the cursor
oracle (commits `7e9d2494d` and `2fde06e4b`) and no production code. The
mutant of the table above is gone with the `readPath` flag: the scan now
reads a field term through `compileSingleRowExpression`, as it reads a
computed term.

- **Law.** New, with the decision as authority. For every ordered snapshot,
  if two values of an order read that throws give different answers,
  `currentStateAsChanges` throws the error of a throwing read of a visible
  row that passes WHERE. If every value gives one answer, it returns that
  answer or throws such an error. The neighbouring cases:
  - *A row that WHERE rejects, or that an optimistic delete hides.* Its
    error is never owed, and the snapshot returns the ordered rows.
    Authority: `cursor.filtered-bounded-scan` orders "the visible rows that
    pass WHERE", and PostgreSQL and SQLite, which the tie-order decision
    above follows, evaluate `ORDER BY` over the rows that WHERE keeps.
    Production tests WHERE before it keeps a row for the order. An equality
    WHERE rejects the row in the stored-row prefilter, before the scan
    visits it, so the grammar also holds a comparison WHERE, which only the
    full predicate tests.
  - *A read that no comparison needs.* The scan reads a term "only when a
    comparison needs it", and the decision does not forbid that. A lone
    ordered row, a zero limit, the second term of a row that no row ties on
    the first, and a tie group that the limit cuts have one possible answer,
    so the model allows that answer or the error. Production returns for the
    lone row and for the untied second term, and throws for the zero limit.
  - *The index.* An index reads the field of every row when it is built and
    when a row is written. An eager Collection's first ordered snapshot
    tries to build the index, the build fails with the warning "Failed to
    create auto-index", and the snapshot scans and throws the row's error.
    `createIndex` throws "Failed to evaluate index expression" and creates
    no index. A write of a throwing row under an existing index throws and
    crashes the Collection. So no index orders a row whose read throws. The
    property judges the eager route; the other two are outside it.
  - *A WHERE that reads the throwing path.* The row fails WHERE and the
    snapshot returns the others. No oracle owns "a predicate that throws on
    a row rejects it", so the property does not judge it.
  - *A root field.* The Collection reads every root field when sync writes
    the row, so a root getter that throws fails the write. Probed: the write
    throws the getter's error.
- **Reach.** Fourteen declared states. Each has a constructed history that
  five bases enter in each campaign. The generated histories entered them as
  follows (fixed seed 24910003, one random run): a field term 12, 16; a
  computed term 11, 11; a second term behind a tie 17, 16; a bounded answer
  36, 38; a row that passes WHERE beside one that fails 18, 21; an
  optimistic row 6, 10; two throwing rows 18, 14; a lone ordered row 6, 0;
  an untied second term 6, 3; a tie group that the limit cuts 4, 3; WHERE
  rejects every throwing row 4, 2; only the full predicate rejects it 2, 0;
  an optimistic delete hides the throwing row 0, 1; eager indexing fails
  7, 9. A zero is a state that only its constructed histories reach in that
  campaign.
- **RED.** None on unchanged production: it already throws. The mutants
  below are the proof that the property sees the defect class.
- **GREEN.** `pnpm --filter @tanstack/db exec vitest run
  tests/cursor-oracle.property.test.ts tests/oracle-replay`: 381 tests pass
  (256 in the cursor oracle, 204 before).
- **Mutant.** Four authored mutants of the order read, in
  `scripts/oracle-mutants/throwing-order-read/mutants.json`. Each was applied
  by hand and run against the property alone, then reverted:

  | Mutant | Tests of the property that fail, law `throwing order read` |
  | --- | --- |
  | The read is caught and returns `undefined` | 22: "the bounded snapshot returned [0] where its answer depends on a read that throws" |
  | The read is caught and a new error of the same text is thrown | Fails: "the bounded snapshot threw Error: Error: the rank of row 0 cannot be read; the ordered rows that throw owe threw the error of row 0" |
  | A row whose read throws is left out | 27: "the observed value differs from the owed value", shrunk to a lone ordered row |
  | Order terms are read before WHERE | 5: "the bounded snapshot threw the error of row 0; the ordered rows that throw owe no error" |

  The fourth mutant passed the first version of the property (`7e9d2494d`),
  whose only WHERE was an equality; the comparison WHERE of `2fde06e4b`
  rejects it. Eight calibrations bind a wrong observation to a constructed
  history: a row ordered as nullish, a skipped row, a bounded prefix, another
  error with the same text, the error of a row that an equality rejects, of
  a row that a comparison rejects, and of a hidden row, and a wrong order
  where no read is needed.

  `pnpm gap-report --package packages/db --source
  src/collection/change-events.ts --config vitest.index-scans.config.ts
  --seed 24910003 --contexts 4 --mutants
  scripts/oracle-mutants/throwing-order-read`, run `174296bd5fb0` at
  `2fde06e4b`, against run `394ef297d904` one docs-only commit before the
  parent (the same seed and owners, with `utils/comparison.ts` as a second
  source): 171 generated keys in both, none new and none gone. No key that
  was killed before survives. One that crashed is now killed under `throwing
  order read`: `if (eq)` → `true` in `compileStoredRowPrefilter`, which the
  comparison WHERE reaches. 155 of 171 are killed (154 before), and the four
  authored mutants are killed: the first two under `throwing order read`,
  the last two first by `cursor.local-order-fixed`, which counts a second
  read of a term.

  | Function | Killed | Gaps |
  | --- | ---: | ---: |
  | `getOrderedKeys`, with its `compare` | 65 | 0 |
  | `currentStateAsChanges`, with `accept` and `collect` | 45 | 0 |
  | its `scanRows` | 13 | 1 |
  | `compileStoredRowPrefilter` | 10 | 0 |
  | `createFilterFunctionFromExpression` | 5 | 2 |
  | `createFilteredCallback` | 17 | 13 |

  The gap of `scanRows` is `value !== undefined` → `true` at line 125. The
  two of `createFilterFunctionFromExpression` are `return false` →
  `undefined`, `true` in its catch at line 227, which no history of these
  owners reaches: a WHERE that throws on a row. The thirteen of
  `createFilteredCallback` belong to the subscription path and are those of
  the earlier runs.
- **Limits.** Integer ranks 0 to 3, `null` and `undefined`; a nested field
  or `coalesce` of it, alone or after one integer field; WHERE absent, one
  equality, or one comparison, on another field; at most eight synced rows, two optimistic
  inserts, two optimistic deletes and two throwing rows; limits 1 to 3 plus
  the zero and unbounded snapshots. `optimizedOnly`, a manual index, a
  failing index write, the eager build's warning, and a subscription's
  snapshot request are outside.

One finding for the maintainer: an eager Collection repeats the failed index
build, and its warning, on every ordered snapshot of the throwing field. The
snapshot still throws the row's error, so the law holds.
