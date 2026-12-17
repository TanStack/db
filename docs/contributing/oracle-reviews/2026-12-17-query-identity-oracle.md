# Query identity oracle (conformance slice three)

This slice of #2541's conformance conversion moves the query-input scenarios
of the shared suite into one `oracleProperty` owner,
`packages/db/tests/conformance/query-identity-oracle.ts`. Each framework's
conformance oracle file registers it with its driver and hook.

## Laws and authority

The laws restate contract.ts's query-identity law (1.0, maintainer
decisions 2026-10-22 and 2026-10-23) and its rejection paragraph. No law
is new, and none changed.

| Law | Replaces |
| --- | --- |
| current input rows | `basic-select`, `config-object-input`, `param-recompile`, `recompile-drops-stale-keys`, the reactive branches of `unhashable-query`, `unhashable-recompile` and `source-id-reuse-in-one-query` |
| identity rejection | `unhashable-query`, `unhashable-recompile`, `source-id-reuse` (with its keyed grammar and fresh binding), `source-id-reuse-in-one-query` |
| compile rejection | `grouping-operator-switch`, `compile-error-after-rerender` |
| no rows after rejection | the `expectNoRowsAfterRejection` reads in those scenarios |
| swap publications | the publication checks in `source-id-reuse` (reactive bindings) |

When a step breaks two rules at once (an `fn.where` over a claimed ID, or a
compile error over one), the contract does not order the checks, so the
model accepts either rejection.

Design grammar: one trigger fired. The model's `stepExpectation` has more
than one branch per law, because each step kind decides which laws speak.
The parts list is: claims (a map from Collection ID to object), an
unhashable filter, a collision, a compile error and an own key. Each part
changes one law's prediction, and the constructed histories give each part
a witness.

## Reach

There are twenty declared states. Twelve constructed histories enter them
under each identity policy, and a reactive driver declares only its own
states. The suite's enumerated claim grammar stays as fixed histories of
the identity law: 32 histories, plus 108 for a comparing binding. Under the
reweighted grammar, one random campaign of Vue's rows law (20 generated
histories) reached 13 of its 17 states without the constructed histories.
It missed the grouping switch, a narrower recompile, a swap after a
disabled step and an empty key; constructed histories enter those.

## Results on unchanged production

All units pass on `3d1dc8f19`'s production code, calibrations included:

| Registration | Units |
| --- | --- |
| React (`react`, `react (dependency list)`, `react (DbClient)`) | 1152 |
| Preact | 384 |
| Vue | 244 |
| Solid | 244 |
| Angular | 244 |
| Svelte and `svelte (DbClient)` | 628 |

Two driver defects surfaced on the first runs, and both are fixed in the
drivers:

- React's and Svelte's `DbClient` controllable mounts turned a disabled step
  into `{ client }` with no query. React now passes the conditional config
  form (`{ query, client }`, whose callback returns nothing), and Svelte
  returns the null input itself. Svelte keeps a hook's claims until unmount.
- A client registration overrode only its controllable mounts, so its
  callback and config histories ran on the plain path. `throughClient`
  routes them through the client.

The reuse error's message names the generated Collection ID. The driver
records it as `<x>` or `<y>`, so two runs record the same trace.

## Mutants

| Mutant | Result |
| --- | --- |
| M-A: Vue's watch effect does not clear the keyed map and ordered rows | 11 units fail `current input rows`: after a swap the keyed state keeps A's rows |
| M-B: core's `claimLiveQuerySourceIds` checks a query's sources only against each other (`prior` dropped) | 68 units fail across React's three registrations: `identity rejection` (66), `current input rows`, `no rows after rejection` |
| M-C: core replaces the claim map on each query instead of merging it (a check against only the previous query) | 21 units fail `identity rejection` on React's three registrations |
| M-D: Vue clears its rows only when the new binding compiled | survives |
| M-E: Vue drops `deps.forEach(toValue)`; Svelte drops its dependency reads | 15 units fail `dependency recompile` in each |

M-D survives because Vue's `rows` accessor returns nothing for a rejected
input, whatever the map holds. Only a caller that kept the keyed-state Map
object from an earlier read could see the rows left in it. The rejection
law speaks only about reads; see the decision below.

## Gap reports

Seed 2541, `--contexts 2`, `@tanstack/oracles` 0.0.7 from its release
commit. "Before" is `main` at `3d1dc8f19`; "after" is this branch. Each
hook's owned file. The results are pending and get added here when the
runs finish.

## A kept keyed-state Map after a rejection

M-D survived. A probe through each conformance driver kept the `state` Map
and `data` array a binding returned, rejected the next input, and read them.
React, Preact, Solid, Angular and Svelte keep both. Vue emptied the Map but
kept the array. Every framework's new read throws or shows no rows.

Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: a value a
caller kept from an earlier read is not part of the contract; the no-rows
law speaks about reads. Vue's watch effect therefore clears its map and
array only after an input compiles: the clear that ran before rethrowing a
rejection is removed. Vue's conformance oracle file (1260 units) and its
suite pass after the change.

## Dependency lists

Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: a changing
dependency recompiles the query. Vue and Svelte register a driver whose
query callback reads its parameter untracked, so only the dependency list
carries each change, and the rows law is stated for that list
(`dependency-recompile`). Both pass on production, and M-E fails it. Before,
the drivers read the parameter reactively as well as listing it, so the list
decided nothing; that is why `deps.forEach(toValue)` survived in #2590.

A probe on Vue shows that a ref the callback reads is tracked with or
without the list, even with `[]`. The Vue guide's "Bad - missing
dependencies" example (a ref read in the callback with `[]` as deps) works
as well as its "Good" one.

## Limits

- One binding per history, over three source objects with fixed rows, and
  no source writes.
- A rejected binding takes no further input. Recovery after a rejection
  belongs to the status oracle.
- Window moves, retention of an unchanged explicit key, Suspense and
  `DbClient` preloads stay with their owners.
