# Conformance suite retirement (conformance slice five)

This last slice of #2541's conformance conversion registers the three
remaining shared modules through `oracleProperty` and deletes
`packages/db/tests/conformance/suite.ts` and `runSuite`.

## Design

Each module registers one `oracleProperty` with one law per framework driver.
Its enumerated histories are the cells of its grammar.

| Owner | Law | Histories per common driver |
| --- | --- | --- |
| `framework.<driver>.indexing-config` | hook output indexing | 16 configurations |
| `framework.<driver>.row-snapshot` | row snapshot isolation | 320 (Solid 352; `solid-local-only` 176) |
| `framework.<driver>.public-field` | public field destinations | 24 destination cells, 60 overlap cells, 56 chains and 32 kept chains; Vue, Solid, Svelte and Angular add 12 functional overlap cells |

- The comparisons stay where they were. `oracleAssertion` from
  `oracle-assertion-adapter.ts` marks them, so a mismatch is a violation of
  the property's law, and a production or cleanup error stays a driver
  error. `window-history-oracle.ts` uses the same adapter.
- Each history checks that it entered exactly the checkpoints that its
  premise declares, so no history takes credit for a checkpoint that another
  history reached. The enumerated reach test requires every declared state at
  least once. The old runners also checked how many cases reached each state
  over the whole grammar; that count is not kept, so a grammar that dropped
  some cells of a state and kept others would still pass the reach test.
- One history per grammar cell keeps the framework's determinism test small:
  it reruns at most eight evenly spaced histories. With one history per input
  and write path, the determinism test reran the whole grammar, which took
  about 27 s per driver.
- The overlap comparisons in `runPublicFieldOverlapCell` are now marked too.
  Core's `includes-context-transport.grammar` owner calls the same function,
  so an overlap mismatch there is now a violation of its law instead of a
  driver error. Either way the test fails.
- React registers each property once, through its one derived-identity
  production path, as the earlier slices did. The suite also ran the
  `react (dependency list)` driver, which calls the same API.
- Solid's local-only receiving path moved from an `it.each` in
  `conformance.test.tsx` to a `row-snapshot` registration with
  `solidLocalOnlyDriver`, sync writes only, as before.

## Design grammar and TLA+ review

A design-grammar pass and a TLA+ model of each borrowed-value law
(`~/.cache/identity-slice/dg/`, not committed) found no simplification. They
found inputs that the grammars did not reach and statements that were looser
than the checks. The maintainer decided (Kyle Mathews, 2026-12-18):

- D1. The oracles must explore the full input space, so the missing
  histories are added, although the slice is then more than a conversion.
- D2. When an automatic index appears is free. The law says that it exists
  once a downstream query filters the output.
- D3. Eager mode with a constructor gives exactly one automatic index, of
  that constructor, on the filtered field.
- D4. The identity and sharing of the containers in a borrowed value are
  user values and must be kept. The virtual keys are not user values. Hook
  output identity stays free.
- D5. A row that a binding published at an earlier cut keeps its value after
  later writes.
- D6. For Solid, whose data rows are live store rows (accepted design S2,
  [Solid native store review](2026-10-30-solid-native-store-review.md)), a
  published data row must instead follow the current source row of its key
  while the query stays mounted. Solid's keyed `state` rows are new objects
  on each change, so they keep the D5 rule. A driver declares this with
  `publishesLiveRows` in `contract.ts`.
- D7 (Kyle Mathews, 2026-12-21). A bad indexing config is checked early and
  thrown immediately, so a rejection does no wasted work. The hook's mount
  throws, and nothing that the hook built still reads the source: the caller
  got an error instead of a handle, so it could never release it. A scratch
  probe through the Vue hook measured this before the decision (the error
  comes from the mount; the source has no reader after it). The check reads
  the stage that throws and the source's `subscribers` list, which names live
  queries, Effects and subscriptions.
- D8 (Kyle Mathews, 2026-12-21). The held optimistic edit of the
  `store-proxy` shape keeps assigning only the scalar in this pull request,
  as an allowance for issue #2625 (see Limits). Core's copier gets its fix in
  a separate pull request, oracle first.
- A manual `createIndex` with no constructor (error 207) gets no law of its
  own. A hook that invented a default constructor already fails the check of
  the output's `defaultIndexType`, so no caller can tell the two readings
  apart.

The TLA+ models passed with the strong configurations (row snapshot: 905,221
distinct states; public field: 85 states), and each weakened configuration
failed as expected. The indexing law is a configuration mapping and needs no
model.

New histories and checks:

- indexing-config: each configuration with an unset option also runs with
  that key omitted from the config object. The automatic index must be on the
  filtered field. A manual index of the configured class is checked whenever
  a constructor is set. The source's settings and index count must not
  change. New states: `option-key-omitted`, `automatic-index`,
  `manual-index`.
- row-snapshot: Date and class-instance field values; the `findOne` input;
  later writes that share containers within a version, across versions and
  across keys; histories that insert one key and delete another. The check
  adds container identity and sharing, exact container prototypes, keyed
  `state` rows, a deleted row's retained value, and the rows published at
  earlier cuts. New state: `published-row`.
- public-field: 28 chains per input, where successive stages apply different
  operations or destinations to the same source row through a newly mounted
  query. Every stage rechecks the rows that earlier stages borrowed and
  published. The first source row is a premise, checked before mount.

## Review round (2026-12-21)

Three reviews from three model families (GPT-5.6-Terra, Kimi K3, Claude
Sonnet 5.5) found no production defect. They found places where a check was
weaker than its law, which this round closes:

- indexing-config: each unset option is independently present or omitted
  (14 to 16 histories); the readers of the source are read after the driver's
  scheduler has flushed and one task turn has passed; only the law's
  comparisons are marked as violations.
- row-snapshot: the sharing and membership families cross all four inputs
  (240 to 320 histories per common driver); arrays with holes, `undefined`
  elements and own non-index properties, and -0, NaN and BigInt values; leaves
  compare with `Object.is`; only the law's comparisons are marked, so source
  premises and the result surface stay driver errors; the statement names only
  the write paths a registration runs.
- public-field: keyed `state` rows are judged at every checkpoint; 32 kept
  chains leave earlier queries mounted; the functional overlap cells run for
  the bindings that compare no query identity; a checkpoint is reached only
  when it compared a row.
- Every calibration names, as its `difference`, the comparison that must
  reject it. Disabling a comparison failed exactly the calibrations that name
  it, for every comparison of indexing-config and public-field and for the
  retained-initial and change-value comparisons of row-snapshot.
- Stale references to the deleted `suite.ts` in `pooling-oracle.ts`,
  `status-oracle.ts` and `contract.ts` now name the commit that removed each
  scenario or the oracle that owns it.

## Calibrations

Each calibration runs a mutant driver through the real production path, and
the check must reject it under the named law, at the comparison that its
`difference` names.

| Owner | Count | Calibrations |
| --- | --- | --- |
| indexing-config | 15 | a hook drops the indexing options; drops only the constructor; drops only the mode; swaps the Basic and BTree constructors; admits eager mode without a constructor; indexes another field than the filtered one; reads an omitted mode as eager; creates an index on the source; changes the source's indexing settings; reads a config whose only key is an undefined `autoIndex` as eager; reads a lone undefined `defaultIndexType` as a constructor; rejects a bad config only at the first flush; leaves a live query reading the source when it rejects a bad config, at once, after a microtask, or after a 0 ms timer |
| row-snapshot | 32 (Solid 33) | the earlier ones (a stale value; an added undefined field; a dropped explicitly undefined nested field; a lost array-subclass method; a binding that writes into a borrowed source row; damage confined to the last admitted source row; a damaged local original), a source whose retained initial row or first change values are damaged copies, a binding that damages an earlier published keyed `state` row (Solid too), an optimistic action whose `mutation.original` is damaged, on Solid a binding that shows its live data rows as its keyed state rows, a binding that densifies array holes, drops an array's own property, or turns -0 into 0, NaN into null or a BigInt into a number, and a source that damages only a previous value, swaps a container of a previous value for an equal clone, returns a current row that holds an equal clone, damages a nested object of its last admitted row, returns a damaged copy of its current row, or damages the value of a delete change; a binding that damages an admitted Date, swaps a borrowed container for an equal clone, splits a shared nested object, caches a copy by container across rows or across versions, turns a null-prototype container into an ordinary one, turns a class instance into a plain object, shows a stale keyed state row, keeps a deleted row, or damages a row it published at an earlier cut (on Solid: hands out rows that stop following the source) |
| public-field | 19 to 21 | the earlier eleven (a binding drops the fields at the toString destination, for a callback and for a config input; a dotted alias drops its siblings; keeps the full length of a borrowed array; replaces a borrowed array subclass with a plain array; writes through into the borrowed source row; redefines the borrowed value as non-writable; keeps a field of the previous stage after the source dropped the key; drops an own undefined field; changes a row it published at an earlier stage; writes through only when it mounts the second query of a chain), keyed `state` rows only that drop those fields or a changed earlier keyed state row, an earlier kept query damaged by a later mount, a kept chain's second query that writes through, a functional cell (where it runs), and on Solid, rows that stop following the source |

The row-snapshot calibrations replace the checker examples of the deleted
`row-snapshot-calibration.test.ts`; the array grammar now generates the holes
and `undefined` elements that its hole examples judged. A local source that
returns no original fails only a source premise, so it is no longer a
calibration of the hook law; that premise check stays. Its two cleanup-order examples judged the
old aggregate runner, which no longer exists; `ScenarioLifetime` keeps its
own examples in `conformance-scenario-lifetime.test.ts`.

## Results on production

No production code changed. All three properties pass in every framework,
with their reach, calibration and determinism tests. Each package ran
`vitest run <conformance oracle file> -t <property> --maxWorkers=2` on the
reviewed branch:

| Package | indexing-config | row-snapshot | public-field |
| --- | --- | --- | --- |
| React | 33 | 354 | 193 |
| Preact | 33 | 354 | 193 |
| Vue | 33 | 354 | 206 |
| Svelte | 33 | 354 | 206 |
| Angular | 33 | 354 | 206 |
| Solid | 33 | 597 (with `solid-local-only`) | 207 |

React's Suspense indexing receiver, which shares the admission check, passed
583. Core's `includes-context-transport.grammar` owner
(`packages/db/tests/query/includes-context-transport-oracle.test.ts`), which
shares the overlap runner, passed 251.

## Gap reports

Each package ran `pnpm gap-report --package packages/<package> --source <owned sources> --seed 2541 --contexts 2` on Arca, with `@tanstack/oracles` 0.0.7 built from its release commit. The "before" runs used `bbe5092a1`, the parent on `main`. The "after" runs used `e6626d3ea`, the head after the review round. The later commits change only formatting, one added check and the calibration patterns. The comparison uses stable mutant keys.

| Package | Mutants | Before | After | Lost kills | New keys |
| --- | --- | --- | --- | --- | --- |
| Preact | 52 | 41 killed, 11 survived | same | 0 | 0 |
| Angular | 118 | 27 killed, 91 setup errors (TanStack/oracles#430) | same | 0 | 0 |
| Vue | 137 | 115 killed, 21 survived, 1 unreached | same | 0 | 0 |
| Solid | 208 | 136 killed, 68 survived, 3 unreached, 1 crashed | same | 0 | 0 |
| Svelte | 169 | 121 killed, 45 survived, 3 unreached | 121 killed, 44 survived, 3 unreached, 1 framework error | 0 | 0 |
| React | 253 | 107 killed, 106 survived, 35 blocked, 5 crashed | same | 0 | 0 |

The Svelte framework error is `useLiveQuery.svelte.ts:M24`, which deletes `unwrappedParam.startSyncImmediate()`. It survived before, and #2590 tracks it as an allowed gap. After, the determinism test of `framework.svelte.binding-retention.release` recorded two different traces of one history after unmount, so the mutant makes those rows depend on timing. That is not a kill, and #2590 records it. The "after" runs at `342fe2c06`, before the review round, gave the same counts for all six packages.

The time goes to survivors. A killed mutant fails in seconds, but a survivor runs every owning oracle file to its end (React: about 6 minutes for each of its 106 survivors).

## Mutants

Each hand mutant changed production code and ran the property it targets, one
mutant at a time. The framework mutants changed
`packages/vue-db/src/useLiveQuery.ts`; the indexing and core mutants changed
`packages/db/src` and rebuilt it. Every mutant failed under its target law.

| Mutant | Law | Failed tests |
| --- | --- | --- |
| The hook drops a config's `autoIndex` and `defaultIndexType` (earlier) | hook output indexing | 10 |
| The hook deletes each borrowed row's `extra` field in place (earlier) | row snapshot isolation | 117 |
| The hook copies each row without the fields that `Object.prototype` names (earlier) | public field destinations | 75 |
| The hook damages a Date in a borrowed row | row snapshot isolation | 27 |
| The hook damages a deleted row's retained value | row snapshot isolation | 20 |
| The hook keeps a stale keyed `state` row | row snapshot isolation | 265 |
| The hook gives `state` rows a null prototype | row snapshot isolation | 26 |
| The hook damages a row it published at an earlier cut | row snapshot isolation | 265 |
| The hook swaps a source container for an equal clone | row snapshot isolation | 147 |
| The hook writes into the source row | row snapshot isolation | 265 |
| The hook reuses a published row for the next stage | public field destinations | 95 |
| Core's automatic index covers another field | hook output indexing | 8 |
| Core reads an omitted mode as eager | hook output indexing | 3 |
| Core indexes the source Collection | hook output indexing | 17 |
| Core validates the indexing config only after it starts sync (D7) | hook output indexing | 6; both bad-config histories find one reader left on the source |
| Core writes a borrowed field through to the source | public field destinations | 79 |
| Core drops an own undefined field | public field destinations | 74 |
| Core redefines a borrowed descriptor | public field destinations | 63 |

## Limits

- Each row-snapshot history has at most one insert and one delete. A live
  row of a binding that publishes live rows (Solid) whose key left the source
  has no promised value and is not judged. A hook that writes a virtual key
  (`$key`, `$origin`, `$collectionId`, `$hasPendingWrites`) onto a borrowed
  source row is not observed, because the virtual keys are not user values
  (D4).
- Hook output identity is not judged (D4). Cycles in source values are not
  judged. Map and RegExp values stay by-reference leaves.
- The held optimistic edit of the `store-proxy` shape assigns only the
  scalar. When a Solid `createStore` proxy is assigned into a Core draft,
  Core's copier (`packages/db/src/proxy.ts`, the symbol copies in
  `deepClone` and in the `original` copy) copies the store's own symbols, so
  the copy holds `Symbol(solid-proxy)` that points to itself. A scratch probe
  showed this for the held optimistic `get`, `mutation.modified`, the
  local-only draft `get`, and the settled sync `get`. A plain object has no
  cycle. Issue #2625 records it. D8 (Kyle Mathews, 2026-12-21): this pull
  request keeps the scalar-only held edit as an allowance, and Core's copier
  gets its fix in a separate pull request, oracle first.
- A rejected config is judged at mount and by the source's readers, after
  the driver's scheduler has flushed and one task turn has passed. Work that
  a hook does without a reader of the source, such as an unused object, and a
  reader added later than that wait are not observed. On Angular the hook's
  effect hands the same rejection to the ErrorHandler at the next tick; the
  same error object is accepted there.
- Kept public-field chains run only for pairs of vertices whose source rows
  hold one kind of target. A kept query whose dotted value meets an array
  target, or whose length operation meets an object target, has no stated
  result: on Vue, the 24 such histories keep an array where the model expects
  an object. That projection rule is an open question, not a promise.
- Core's optimistic draft drops an own non-index property of an array (a
  scratch probe through the Vue hook: a sync write keeps `label`, a
  `collection.update` draft does not). Core's normalization is outside the
  row-snapshot law, whose facts come from what the source admitted, so it is
  recorded here and not judged.
