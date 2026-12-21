# Conformance suite retirement (conformance slice five)

This last slice of #2541's conformance conversion registers the three
remaining shared modules through `oracleProperty` and deletes
`packages/db/tests/conformance/suite.ts` and `runSuite`.

## Design

Each module registers one `oracleProperty` with one law per framework driver.
Its enumerated histories are the cells of its grammar.

| Owner | Law | Histories per common driver |
| --- | --- | --- |
| `framework.<driver>.indexing-config` | hook output indexing | 14 configurations |
| `framework.<driver>.row-snapshot` | row snapshot isolation | 240 (Solid 264; `solid-local-only` 132) |
| `framework.<driver>.public-field` | public field destinations | 24 destination cells, 60 overlap cells and 56 chains |

- The comparisons stay where they were. `oracleAssertion` from
  `oracle-assertion-adapter.ts` marks them, so a mismatch is a violation of
  the property's law, and a production or cleanup error stays a driver
  error. `window-history-oracle.ts` uses the same adapter.
- Each history checks that it entered exactly the checkpoints that its
  premise declares. This keeps the exact reach counts that the old runners
  checked over the whole grammar. The enumerated reach test also requires
  every declared state.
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

## Calibrations

Each calibration runs a mutant driver through the real production path, and
the check must reject it under the named law.

| Owner | Count | Calibrations |
| --- | --- | --- |
| indexing-config | 11 | a hook drops the indexing options; drops only the constructor; drops only the mode; swaps the Basic and BTree constructors; admits eager mode without a constructor; indexes another field than the filtered one; reads an omitted mode as eager; creates an index on the source; changes the source's indexing settings; rejects a bad config only at the first flush; leaves a live query reading the source when it rejects a bad config |
| row-snapshot | 24 | the eight earlier ones (a stale value; an added undefined field; a dropped explicitly undefined nested field; a lost array-subclass method; a binding that writes into a borrowed source row; damage confined to the last admitted source row; a damaged local original; a local source that returns no original), and a source that damages only a previous value, swaps a container of a previous value for an equal clone, returns a current row that holds an equal clone, damages a nested object of its last admitted row, returns a damaged copy of its current row, or damages the value of a delete change; a binding that damages an admitted Date, swaps a borrowed container for an equal clone, splits a shared nested object, caches a copy by container across rows or across versions, turns a null-prototype container into an ordinary one, turns a class instance into a plain object, shows a stale keyed state row, keeps a deleted row, or damages a row it published at an earlier cut (on Solid: hands out rows that stop following the source) |
| public-field | 11 (Solid 12) | a binding drops the fields at the toString destination, for a callback and for a config input; a dotted alias drops its siblings; a binding keeps the full length of a borrowed array; replaces a borrowed array subclass with a plain array; writes through into the borrowed source row; redefines the borrowed value as non-writable; keeps a field of the previous stage after the source dropped the key; drops an own undefined field; changes a row it published at an earlier stage; writes through only when it mounts the second query of a chain; on Solid, hands out rows that stop following the source |

The row-snapshot calibrations replace the checker examples of the deleted
`row-snapshot-calibration.test.ts`. Its two cleanup-order examples judged the
old aggregate runner, which no longer exists; `ScenarioLifetime` keeps its
own examples in `conformance-scenario-lifetime.test.ts`.

## Results on production

No production code changed. All three properties pass in every framework,
with their reach, calibration and determinism tests. One command per package
ran `vitest run <conformance oracle file> -t "row-snapshot|public-field|indexing-config"`:

| Package | Tests | Duration |
| --- | --- | --- |
| React | 444 | 16.3 s |
| Preact | 444 | 15.7 s |
| Vue | 444 | 58.2 s |
| Svelte | 444 | 57.7 s |
| Angular | 444 | 240.0 s |
| Solid (row-snapshot and public-field, with `solid-local-only`) | 602 | 91.7 s |

Solid's `indexing-config` registration passed 25 tests in a separate run. After D7, `indexing-config` passed 27 tests in each of the six frameworks, and React's Suspense indexing receiver, which shares the admission check, passed 583. Core's `includes-context-transport.grammar` owner
(`packages/db/tests/query/includes-context-transport-oracle.test.ts`) passed
251 tests.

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

- Sharing and membership histories are not crossed with the config input.
  Each history has at most one insert and one delete.
- Hook output identity is not judged (D4). Cycles in source values are not
  judged. Map and RegExp values stay by-reference leaves.
- The held optimistic edit of the `store-proxy` shape assigns only the
  scalar. When a Solid `createStore` proxy is assigned into a Core draft,
  Core's copier (`packages/db/src/proxy.ts`, the symbol copies in
  `deepClone` and in the `original` copy) copies the store's own symbols, so
  the copy holds `Symbol(solid-proxy)` that points to itself. A scratch probe
  showed this for the held optimistic `get`, `mutation.modified`, the
  local-only draft `get`, and the settled sync `get`. A plain object has no
  cycle. Issue #2625 records it.
- A rejected config is judged at mount and by the source's readers. Work
  that a hook does without a reader of the source, such as an unused object,
  is not observed.
