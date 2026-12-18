# Binding rows oracle (conformance slice four)

This slice of #2541's conformance conversion moves the last twelve ordinary
scenarios of the shared suite into `oracleProperty` owners.

## Design

The design-grammar card compared four forms for the rows these scenarios
checked. The maintainer chose form 4 (decision by Kyle Mathews, GitHub
KyleAMathews, 2026-12-17): compare each binding with its own live-query
Collection, and move the one engine claim no core oracle owned into core.

- `binding-rows-oracle.ts` states contract.ts's shared binding law. Its
  model is the binding's own live-query Collection, read at the same cut.
- The `nested-aggregates` scenario's engine claim joins the join result-key
  oracle as a grouped-subquery property. This strengthens that oracle's
  adopted law (a left or full join keeps an unmatched row with own undefined
  fields for its missing side) with a new joined-side kind.

## Results on production

| Owner | Units |
| --- | --- |
| `framework.<driver>.binding-rows`, each of React, Preact, Vue, Solid, Angular, Svelte | 32 |
| `join-result-key.grouped-subquery` | 15 |

All pass, calibrations included. The grouped-subquery property reached all
six of its states in one random campaign without its constructed histories.

## Mutants

| Mutant | Result |
| --- | --- |
| Vue applies inserts but drops updates to its keyed map | 7 units fail `binding rows` |
| Vue drops deletes from its keyed map | 14 units fail `binding rows` |

Calibrations reject an order-only move that keeps the old order, a findOne
that keeps a deleted row, a keyed state that misses an optimistic row, a
missing group that gets coalesce's default, and a dropped unmatched row.

## Gap reports

Not run, by decision of Kyle Mathews (GitHub KyleAMathews), 2026-12-17. The
argument stands in their place: this branch changes no production code and
no existing oracle owner. It adds two owners (`framework.<driver>.binding-rows`
and `join-result-key.grouped-subquery`) and removes twelve ordinary suite
scenarios, which the gap runner never credited as owners. With the same seed,
every mutant an existing owner killed on `main` is still killed, so no kill
can be lost; only the new owners can add kills. Which kills they add is not
measured.

## Review round 1 (2026-12-17)

CodeRabbit reviewed `629029b55` and reported five items, all fixed:

- Reach is recorded only when the named change occurs: an order-only move
  must change the rows' order by age, and an issue moved to its own owner
  enters no child or joined-side state.
- A cut fails when the binding has no live-query Collection to read.
- Teardown of an optimistic write releases the server and waits for
  settlement before the sources clean up, even when `apply()` rejects.
- The grouped-subquery driver builds its query inside the cleanup scope.
- The law names the optimistic read point the driver uses: after the update
  scope returns and before the server confirms.

## Review round 2 (2026-12-17)

CodeRabbit reviewed `d5879cad5` and reported three items:

- Fixed: deleting an issue whose owner is already gone no longer enters the
  child or joined-side change states.
- Fixed: the constructed histories keep the generated base's people, issues,
  ages and writes, and change only what their state needs. The
  grouped-subquery builder keeps the base's other rows and values in a third
  group. When a base allows no order-only move (ages 18 and 60, ties broken by
  id), the builder gives its first two people room to move.
- Decided: the gap comparison is not run (see "Gap reports").

## Limits

- Query results themselves are judged by core's query oracles.
- One binding per history; status, recompilation and publications between
  settled cuts belong to their own owners.
