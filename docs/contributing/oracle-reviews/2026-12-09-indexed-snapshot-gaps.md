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
  without a row. On the code before the change, the mutant that never takes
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

- `getOrderedKeys`, line 360 at `008d082f8` (355 at `cb746edea`),
  `readPath(row, expression.path, true)` → `false`. The flag makes an order
  read that throws, such as a getter on a nested path, fail the snapshot. A
  computed order term fails the same way; a WHERE read that throws counts as
  false. No contract states what a snapshot owes when an order read throws.
  With that decision, either a history with a throwing nested getter kills
  the mutant, or the flag and its branch in `readPath` go. A root field
  cannot throw here: the Collection reads every root field when it stores
  the row.
