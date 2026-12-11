# SQL-consistent sort domains and extraction histories

The maintainer directed TanStack DB to follow PostgreSQL/SQLite ordering and
affirmed that alignment. This record maps their common comparison algebra.
It does not adopt a SQL type/coercion system, require a runtime validator or
fallback, or grant a mutation-gap allowance.

## Common contract and authority

[PostgreSQL B-tree behavior](https://www.postgresql.org/docs/current/btree.html#BTREE-BEHAVIOR)
expressly governs general sorting semantics. Comparison equality is an
equivalence relation; strict order is transitive; and exactly one of less,
equal or greater holds for every comparable pair. Result signs encode those
relations. [ORDER BY](https://www.postgresql.org/docs/current/queries-order.html)
connects sorting to the type's default B-tree operator class.

[SQLite custom collations](https://www.sqlite.org/c3ref/create_collation.html)
requires stable signed comparisons, equality symmetry/transitivity and
strict-order reversal/transitivity. It does not define behavior for a callback
that violates those requirements. PostgreSQL supplies explicit reflexivity
and trichotomy; SQLite's four bullets are not presented as an independently
complete axiom set.

Retain the existing ordered on-demand rule: each authored sort expression has
one otherwise supported non-nullish value type throughout its declared source
domain, with null/undefined allowed. Its resolved sort comparison, including
configured collation, must be a consistent total preorder on that domain.
Comparison-zero defines sort equivalence, strict comparison is transitive,
and exactly one of less, equal or greater holds for each non-nullish pair.

Sort-equivalent values consequently have the same comparison sign against
every third value in either argument position. If a~b and a<z, b~z contradicts
equivalence transitivity, while z<b would imply a<b by strict transitivity.
Trichotomy therefore leaves b<z; the other cases follow by exchanging values
and argument positions. Tied endpoint representative choice remains private.

The entire declared domain must satisfy the condition; one acquired page
cannot establish it. Comparison-zero is not WHERE equality, JavaScript
identity or stable row-key ordering. Existing type support, coercion,
null placement, fully loaded local-query behavior and #1882 custom-order
full-source routing remain. No runtime validation, new throw, recovery or
fallback policy follows.

## Retired normal recipe and preserved evidence

The original normal Array grammar used lexical comparison of wrapped values
d, String(d) and String(t), where d is 2–9 and t is 10–19. At depth one:

```text
[d] < [String(t)] < [String(d)]
[d] ~ [String(d)]
```

That contradicts strict transitivity. Equal wrapping to depths two and three,
reversed direction, different keys and extraction order preserve the defect
in the comparison domain. A total keyed order for one finite source does not
repair that value relation. The SQL direction therefore retires this recipe;
it need not remain a failing normal oracle.

The [retirement ledger](2026-12-07-ordered-pagination-history.md#sql-order-consistency-and-recorder-evidence)
preserves the complete original source, all three fixed histories, all 24
receiving identities, every generator bound, seeds/budgets and all 133 raw
failure bindings/identities. Complete raw failure records remain in the bound
private packet. No prior accepted coherent mixed normal history was identified
or removed: the original recipe was always nontransitive, and the later six
coherent mixed-domain probes were a new unadopted private candidate.

The old 30 determinism failures are independent recorder failures. Review of
all 204 old/current failing trace pairs proves that they differ only in
`refetch-select-permutation-<digits>`, the generated source ID. The other
historical report/calibration failures remain at their original source cut;
none becomes a production mutant kill.

## Independent recorder correction

The driver records stable history-local labels for actual Query keys.
Actual keys still determine same-demand matching. History-local labels abstract
opaque Query key names while preserving their equality partition; actual
request metadata remains separately observed. Full-trace determinism remains
strict. The exact repaired
determinism preflight and the preceding private full run pass; their original
failed attempt and all raw journals remain unchanged.

This correction and the common SQL docs/comments are separable from the new
domain grammar. Their validity does not require a mixed-Array admission
decision. The complete normal candidate also replaces the retired recipe
before claiming a passing normal Array baseline.

## Normal receiving domains

The selected normal controls use numeric or homogeneous-string leaves within
the existing Array/comparison promises. The Array owner already checks numeric
Array ordering and equal/prefix behavior; configured string ordering and
congruent callbacks retain their existing API contracts. The provider interprets
the actual recursive comparison, while the expected result uses independent
ordinal classes. SQL supplies consistency, not JavaScript Array typing.

For d=2–9 and t=10–19, A/B/C receive the following leaves, each wrapped at the
same depth one through three:

| Normal domain | A | B | C | Resolved string mode | Ascending classes |
| --- | --- | --- | --- | --- | --- |
| Numeric ties | d | d | t | Lexical | A~B<C |
| Numeric distinct | d-1 | d | t | Lexical | A<B<C |
| Lexical string ties | String(d) | String(d) | String(t) | Lexical | C<A~B |
| Lexical string distinct | "0"+String(d) | String(d) | String(t) | Lexical | A<C<B |
| Locale numeric string ties | String(d) | "0"+String(d) | String(t) | en-US,numeric:true | A~B<C |
| Custom congruent string ties | String(d) | "0"+String(d) | String(t) | Stable numeric-string callback | A~B<C |

The locale/custom controls tie different spellings rather than only identical
strings. All domains retain a strict neighboring value, so wrong value signs
or ignored collation cannot hide behind an all-equal fixture.

These are selected normal test domains, not a recursive leaf-homogeneity
restriction. Coherent mixed Arrays are neither declared unsupported nor newly
admitted. The [sealed private investigation](2026-12-07-ordered-pagination-history.md#sql-order-consistency-and-recorder-evidence)
retains all six earlier domains, models, source snapshots, observations and
725-check result as conditional research. Its separate admission question
does not gate this accepted SQL/recorder repair or the normal controls above.

## Grammar, receivers and comparison

The scalar grammar keeps its original draw order, widths 2–4, offsets 0–1,
rounds 2–4, seed 20261124 and budget 25. The Array grammar keeps its keys,
depths, directions, key forms, extraction starts, all six concrete permutations,
one/two-cycle bounds, seed 20261201 and budget 25.

All 24 old receiving identities/builders remain. Another 144 fresh
constructions cover the six normal domains at those routes. The same model,
native Query/Collection driver and public checker judge source values,
scalar windows, report counts and actual receiving reach at preload and every
settled extraction change. Provider options and a full value-sign matrix are
compared with independent ordinal classes. Missing-state/permutation,
incomplete-answer, wrong-direction/relation and spurious-report controls use
that same checker.

The pre-edit inventory names numeric live-query Collections and direct
complete Array subscriptions through real Query Core, both static/function
keys and every settled cut. External backends, frameworks/followers, Array
cursors, backend changes, optimistic holds and failures remain outside scope.
No production runtime change is part of this candidate. A newly found
supported-domain RED would require its full receiving gate before repair.

## Current candidate evidence

The source-reviewed normal owner at SHA-256
`624792100ce1ec4b7e7c8935dc075e54d6266563cafe1bfbe9e88af32c874d4f`
passed its full unchanged-production baseline: **725/725**, no failed or
unselected tests, in 582.32 seconds. All 1,635 frozen inputs remained unchanged.
The command used the private frozen-snapshot configuration, one Vitest worker,
and no property/replay/run overrides. The [execution summary](2026-12-07-ordered-pagination-history.md#sql-order-consistency-and-recorder-evidence)
records its normalized command and exact results; [artifact bindings](2026-12-07-ordered-pagination-history.md#sql-order-consistency-and-recorder-evidence)
bind the original source, configuration, frozen inputs, raw logs and receipts
without publishing machine-local paths or runtime archives.

Each scalar campaign ran 35 generated histories, reaching both declared states
at least 17 times in the fixed campaign and 13 times in the random campaign.
Each Array campaign ran 865 generated histories: every original route reached
at least 35 times and every domain route at least five times. The [reach summary](2026-12-07-ordered-pagination-history.md#sql-order-consistency-and-recorder-evidence)
preserves all state counts. All 199 checker calibrations and 179 trace
determinism units passed. These are this normal candidate's results; the
previous conditional mixed-domain run remains separately labeled.

A separate guarded private wrapper then injected one spurious public report
immediately before the same normal checker. Its generated failure supplied
real seed/path/unit coordinates. Direct replay rejected the same `report
relevance` law at `after extraction change 1`; unaltered controls passed both
the campaign and those exact coordinates. This closes practical replay
calibration for this source. It is a checker/replay calibration, not a
production-mutant kill or a supported-domain product RED. Earlier harness setup
and reporter-insufficient attempts remain recorded privately without kill
credit. The [rubric record](2026-12-07-ordered-pagination-history.md#sql-order-consistency-and-recorder-evidence)
states each requirement's evidence and limits.

Current exact M300 and historical I03/Q03 remain OPEN. SQL consistency and a
permitted endpoint representative choice supply no mutation-gap allowance;
source equivalence alone does not close the anchored obligations.
