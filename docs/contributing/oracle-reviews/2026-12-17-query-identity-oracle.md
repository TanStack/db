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

`STATES` has 22 entries. A comparing registration declares the 19 that
apply to it, and a reactive registration the 18 that apply to it: the keyed
states are comparing-only, and the publication states are reactive-only.
Thirteen constructed histories enter them for a comparing registration, and
eleven for a reactive one, because the two keyed builders (an own-key config
and a claim that crosses a keyed step) are comparing-only. The suite's
enumerated claim grammar stays as fixed histories of every law: 32 histories, plus 108 for a comparing binding. The rows law judges
the rows of every step they accept, `A → D → A` included. Under the
reweighted grammar, one random campaign of Vue's rows law (20 generated
histories) reached 13 of the 17 states it then declared without the
constructed histories. It missed the grouping switch, a narrower recompile,
a swap after a disabled step and an empty key; constructed histories enter
those.

ORC-004 controls:

- Reconstruction: each of the ten removed scenarios is a constructed or
  fixed history (table above), and the source-ID scenario's enumeration is
  kept whole.
- Ablation: each dimension enters a state no other does: the filter
  (unhashable states), the source pick (swap, revisit and same-query
  states), the key (empty-key and keyed states), the step kind (grouping
  switch and compile states), the mount form (config and callback states)
  and the fresh source (fresh binding after a claim).
- Range: `minAge` runs 0 to 50, so a step holds every row of its source, some,
  or none; a controllable binding takes one to four steps.
- Exclusion: a controllable history with no step has no input to mount, so
  the grammar's `minLength: 1` rejects it. A reactive driver gets no keyed
  controllable step, because a reactive binding has no keys (contract.ts);
  its config form takes only an empty key. A callback or config mount takes
  no disabled step, because those mounts take one fixed input.

## Results on unchanged production

All units pass with the reviewed head's oracle on production, calibrations
included:

| Registrations | Units |
| --- | --- |
| React: `react`, `react (DbClient)` | 2600 |
| Preact | 1300 |
| Vue: `vue`, `vue (dependency list)` | 826 |
| Solid | 516 |
| Angular | 516 |
| Svelte: `svelte`, `svelte (DbClient)`, `svelte (dependency list)` | 2126 |

`react (dependency list)` calls the same derived-identity API as `react`
and has no historical ids for this oracle, so the identity oracle does not
register it.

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
commit. "Before" is `main` at `3d1dc8f19`. "After" is the reviewed head for
every package. Each hook's owned file.
The results are pending and get added here when the runs finish.

## A kept keyed-state Map after a rejection

M-D survived. A probe through each conformance driver kept the `state` Map
and `data` array a binding returned, rejected the next input, and read them.
React, Preact, Solid, Angular and Svelte keep both. Vue emptied the Map but
kept the array. Every framework's new read throws or shows no rows.

Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: a value a
caller kept from an earlier read is not part of the contract; the no-rows
law speaks about reads. Vue's hook stays as it is on `main`: its watch
effect clears the map and array before it attaches each binding, rejected or
not, which the decision allows. Round 1 of this branch moved the clear after
the rejection throw. Round 2 showed that the move let a synchronous watcher,
woken by the attachment of an accepted recompile, read the previous query's
rows. A clear only for a compiled input, before the attachment, keeps both
laws but costs 4 gzip bytes (esbuild of `src/useLiveQuery.ts`: 1268 to 1272),
so the hook is reverted to `main`.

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

## Review round 1 (2026-12-17)

Three reviews (Claude Sonnet 5.5, GPT-6-Luna, Kimi K3) of `1617d1458`, with
19 items. Changes in this round:

- Swap publications now record and judge the keyed-state publications too,
  since a map can show rows `data` never holds; a calibration publishes an
  old source row in the map for one turn, and the law rejects it.
- A constructed history and a declared state reach an unhashable callback
  mount, which before only a generated history could reach.
- The rows law also takes the enumerated claim grammar as fixed histories.
- A violation for a missing or extra checkpoint names the law that found it.
- LIMITS states that a step breaking two rejection rules may reject with
  either error.
- contract.ts's rejection paragraph and the coverage map's older framework
  rows no longer describe the removed scenarios or Vue's old clear.
- The status record's code-weight update is appended, not edited in place.

Not changed: the Vue clear (round 2 reverts it; see the decision above). A
weaker dependency mutant that recompiles only when the
list's length changes behaves like M-E in these drivers, whose list has a
fixed length, so M-E's result covers it.

## Review round 2 (2026-12-17)

CodeRabbit reviewed `aacaef6c0`: one architecture finding and 12 inline
comments. Changes in this round:

- Vue's hook is reverted to `main` (the architecture finding; see the
  decision above).
- A comparing driver also mounts the keyed controllable form, and the
  claim grammar replays the suite's 108 keyed histories through it, keyless
  ones included, as the suite did.
- Claim-reach lookups skip keyed steps, which record no claim. The fresh
  binding reaches "after a claim" only after a real claim; a reactive
  binding has its own state for a fresh binding after another object under
  its ID.
- The two reads after a rejection use the hook's raw rows, so a surface
  assertion no longer counts as a throw, and a keyed state that is not a Map
  fails.
- A single-source keyed state compares as key-row pairs.
- The last keyed-state publication after a swap must hold the current rows.
- Every law judges the enumerated claim grammar.
- Row observations keep enumerable symbol keys.
- The dependency law also requires that the query callback built the new
  input, and the rejection laws run on the dependency path.
- The coverage map limits the publication law to controllable mounts and no
  longer says client-backed bindings lack generated coverage.

Open question for the maintainer: no oracle judges what a synchronous Vue
watcher reads during a recompile. The Vue publication oracle owns that cut
for source changes and lists query recompilation as not covered.

## Review round 3 (2026-12-17)

CodeRabbit reviewed `a904536bc`: one architecture finding and four inline
comments, all fixed:

- The Vue guide says each dependency entry must itself be reactive; a getter
  that reads only a plain variable never signals a change.
- The coverage map names Svelte over a `DbClient` among the comparing
  bindings.
- Swap publications compare rows in a canonical form that keeps own
  undefined fields, and a single-source state publication as key-row pairs.
- The dependency law counts query callback runs: a step that passes another
  object must run the callback again, even when its content equals the last
  input's. The same object again is no change; the claim grammar's repeated
  disabled step is one.
- A reactive-only state and a constructed history change an unhashable
  filter's threshold (26 to 32), as the removed `unhashable-recompile`
  scenario did.

These changes only add checks and histories, so a gap report on
`a904536bc` gives a lower bound for the final head: every mutant it shows
killed stays killed.

## Limits

- One binding per history, over three source objects with fixed rows, and
  no source writes.
- A rejected binding takes no further input. Recovery after a rejection
  belongs to the status oracle.
- Window moves, retention of an unchanged explicit key, Suspense and
  `DbClient` preloads stay with their owners.

## Addendum, 2026-12-18: gap results

The gap reports finished after #2611 merged. Seed 2541, `--contexts 2`,
`@tanstack/oracles` 0.0.7. "Before" is `main` at `3d1dc8f19`. "After" is
`a904536bc` for every package. Round 3 (`31455fae7`) only added checks and
histories, so every kill on `a904536bc` stays a kill on the merged head.
Each row compares stable mutant keys.

| Package | Mutants | Killed before | Killed after | Lost | Gained |
| --- | --- | --- | --- | --- | --- |
| React | 253 | 107 | 107 | 0 | 0 |
| Preact | 52 | 41 | 41 | 0 | 0 |
| Vue | 137 | 113 | 115 | 0 | 2 |
| Solid | 208 | 135 | 135 | 0 | 0 |
| Svelte | 169 | 113 | 121 | 0 | 8 |
| Angular | 118 | 27 | 27 | 0 | 0 |

No package lost a kill, and no mutant key is new or gone. Three reports are
provisional for causes outside this branch, and each cause is the same on
both sides:

- React: 35 mutants are blocked on both sides, because
  `bound-schema-options-oracle.test.tsx` fails all 158 of its tests under the
  gap runner. Preact's `bound-schema-options-oracle.test.ts` fails all 79 of
  its tests the same way, but blocks no mutant. Both fail the same way on
  `main`.
- Angular: 91 mutants are setup errors on both sides (TanStack/oracles#430).

React's run outlived the job script's six-hour limit and resumed from the
gap runner's store with a twelve-hour limit.
