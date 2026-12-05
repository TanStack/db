# TopK main integration and review

This extends the existing TopK and Index oracle owners. It adds no oracle
framework patch or dependency upgrade. The reviewed starting head was
`bdeb834c231fa54353879ee5467b7732790e7287`; main
`bc9de77d60d3602f02dc5c1ace0520ab7784cd26` was merged normally as
`3b65ec5e4`. The only conflict was the old array's fractional-index import.
The replacement TopK state now uses main's compatible internal helper.
Main advanced to `c54b6f30ba7af9b146cdbcc7797ffc7035124629` during final
verification. It was merged normally as `1c3c39163`; there were no conflicts.
The runtime evidence below uses that base and measured-source SHA-256
`3f0ea68580249e0220bdfbc3bef4431c69811aa42b58ad5098cbdeff5c5c6afb`.

## Law and experiment

TopK selects positive keyed support in its authored window after graph drain.
Surviving source support retains its fractional index, including while hidden.
The public operator APIs, earlier contract tests, and the existing support-window
owner supply these laws. Prior per-row behavior also preserves the requested
window when a comparator invokes the registered mover. This review imposes
no new intermediate-publication order.

The independent source set is sorted by authored numeric rank, then selected
by rank. A signed output relation preserves negative and duplicate residue.
Remembered indices last until source support ends. Generated batch histories
exercise two groups, new rows before/between/after retained rows, multiple new
rows in one occupied gap, reentry, and hidden tail rows revealed on the same
graph. The original typed-key histories still run for every generated input.

Work observations are separate: monotone cold-load comparator calls, one sort-key
extraction per admitted/retracted row, tail comparison calls, and emitted deltas
for small overlapping raw windows. The raw receiver observes work before
orderBy consolidation could cancel redundant deltas. Occupied-merge reach is
bound to a stripped development probe, with history-only prediction.

The Index model independently sums multiplicities. Its existing primitive and
prefixed domains now include neutral positive/negative zero weights. Zero is
one sampling class, rather than two separately weighted operations. Constructed
prefixes reach zero operations on absent and present keys, then restore empty
source state before generated additions. Both 300-history campaigns retain
their run budgets. All 300 old fixed-seed samples remain accepted; the existing
NaN-prefix census reaches 14 histories versus the old 13 and its unchanged
minimum of more than 10. That census observes negative additions, not a proof
of cancellation; the multiset model checks running support.

## Review findings

The raw CodeRabbit review was 6118483182 on the starting head. Its two
additional comments and three inline comments are accounted for separately.

| Item | Original claim | Result and action |
| --- | --- | --- |
| R1 | Mixed-batch reach is recorded before dispatch. | Confirmed instrumentation gap. Actual occupied-merge probe/prediction agreement replaces the input-only marker; bypassing the merge fails reach agreement. |
| R2 | A comparator-triggered move publishes stale bounds. | Confirmed regression. Same-path parent probe returns only row 0; the reviewed code retains rows -1/10 and negative support for 0. Generated comparison fails at the large mixed batch. Read bounds after comparisons; no deferred-move lifecycle is needed. |
| R3 | Small tail batches copy and scan retained rows. | Confirmed. The new tail comparison bound fails before repair. Sort only the appended run; cold/interleaved inputs retain the fresh-array sort path. |
| R4 | Extractor return type is unrelated to comparator input. | Confirmed for the newly added internal cache option. Linked generics/overloads reject mismatched pairs and require an extractor for unlike sort-key types. Grouped options did not previously expose extraction; that part of the claim was inaccurate. Ordinary compile-time regressions supplement the runtime owner. |
| R5 | Indices are unchecked while a row is hidden. | Confirmed observation gap. Remember indices until source removal and reveal retained rows on the same graph. A changed but ordered hidden index fails at reentry. |
| R6 | Mutable release notes claim newly added grouping and removed public APIs. | Grouping existed already, and Index is internal to the package. Preserve the operator exports and correct the PR description. |

The reviewer found useful, reproducible defects and distinct oracle omissions.
The proposed deferred-window machinery was unnecessary, and one grouped typing
claim was imprecise. The review has good signal after verification; use the
reviewer again with independent contract and runtime checks.

## Additional enforcement

Valid graph drains, size reads, constructors, and Index operations now record
completion failures as failed observations. They cannot silently shorten the
trace or count only as uncaught runtime crashes. Omitted-options factories,
custom subclass hooks after consolidation, and grouped hook isolation use
the original typed-key source model and signed comparison.

Mutation testing found two further missing observations: tail rows were never
revealed, and the occupied gaps contained only one new row each. The generated
grammar now distinguishes both. Partial-prefix counts also distinguish a size
getter that ignores its predicate from the absent/all-true cases.

## Production reduction

Multiple unprefixed rows now use the existing NO_PREFIX partition. Removing
the third top-level representation makes ValueMap and PrefixMap classes
unnecessary: plain Maps and the existing Index admission path own their
updates. A single tuple remains the fast path. All four tuple-write sites share
zero-support deletion and latest-value retention. The internal `getIterator` and
`entriesIterators` wrappers are retired. `keys()` enumerates source keys without
reading buckets; join checks peer presence before `get`, and outer emission
checks final peer mass before reading delta rows. Thus skipped buckets stay
unread, while removing generator and entry-tuple allocations. The independent
before/after probe also preserves tuple order, weights, and zero-total keys
with distinct signed rows. Its eager-read control is rejected.

TopK no longer needs an intermediate operator class solely to hold shared
logic, or an isEmpty getter separate from the support update. Existing
exports remain distinct classes. Grouped run still ignores an ungrouped
processElement override; ungrouped overrides still receive four arguments
and a four-argument super call flushes immediately. Grouped inherits that
low-level method as a consequence of shared implementation.

Index filling now bisects every bounded-upper gap. The special open-left
case is unnecessary; surviving indices and strict ordering remain fixed.
This removes a branch and keeps logarithmic recursion for prepend runs.

Attempts to unify all graph wiring, collapse join traversal, use a shared
reduce emission helper, factor hash-bucket upgrades, replace graph draining,
remove duplicate subclass ID assignments, or restructure option capture did not
improve both app compression totals. The graph is unchanged. Outer emission
also drops two redundant empty-index guards: iterating an empty index is empty. Options retain their original call-time capture and
property-read behavior. No public API was removed to buy these reductions.

## RED, GREEN, and calibration

- RED: the extended support-window owner rejects the pre-repair merged code
  at large mixed selection and tail comparison work. The exact original
  reentrant probe also passes on the former per-row implementation.
- GREEN after the final main merge: 1,555 tests in all 60 IVM files, with type
  checks; 2,450 tests in the five DB ordered/pagination/includes receiving
  files. Explicit IVM `tsc --noEmit` and `pnpm lint:changed` also pass.
- Mutants: per-row occupied fallback fails merge reach agreement; changed hidden
  index fails reentry identity; missing neighbor protection fails legal graph
  completion. Later audit entries retain each exact stable anchor.
- Size: `pnpm size:compare --packages db-ivm --files` against current main gives
  package -139 gzip/-147 Brotli; typical app eager -19/-52, lazy 0/-2 bytes.
  Complete typical-app totals are -19 gzip/-54 Brotli bytes. Optional feature
  scenarios can have different compression deltas. Tests and contract
  documentation are source-only and do not ship.
- Runtime: final sequential base/candidate runs use all 84 configurations,
  100 writes, 20 warmups, and three fresh fixture repetitions. The comparison
  reports 0.81x write time and 0.67x cold hydration, no regression flags, and
  a passing regression gate. Newest-50 and recent-comment queries improve
  their cold-hydration geometric means by 38.0% and 37.4%. These measurements
  do not prove universal speedup. Small per-case variations remain.

## Limits and conformance

ORC-001/002/003/005: the contracts, independent models, real D2 receiving
paths and drain cuts remain visible in the existing owners. ORC-004/006:
original histories, new neutral-prefix/closed-gap constructions and planted
wrong implementations distinguish the added dimensions. ORC-007/015: fixed
and random campaigns, original budgets, declared reach and probe agreement
remain active. ORC-008/009: no domain model state was removed; remembered
indices represent support lifetime, and production-only strategies remain
outside the reference. ORC-010: runtime observations preserve the first failed
comparison. ORC-011: no shared semantic-model fault requiring a second
formulation was identified. ORC-013: the new work laws use generated widths
and cardinalities rather than a fixed threshold matrix. ORC-014: these are
real in-process D2 and DB paths; no new external provider/browser claim is
made. ORC-016: ordinary type/grammar checks stay outside oracle files.

These bounded histories do not prove arbitrary comparator side effects, every
JavaScript value, all allocation behavior, or arbitrary concurrent mutation
during internal Index iteration. Real providers retain their separate owners.
The original browser receiving witnesses are unchanged.


## Constructor and option compatibility follow-up

| Item | Verified repair or disposition |
| --- | --- |
| C1 | Constructor comparator and extractor types now share `Sort`; unlike keys require extraction. Invalid pairs fail compilation; valid forms compile. |
| C2 | The grouped constructor again requires its group function. |
| C3 | Grouped factories capture their group getter once, at pipe construction. Generated accessor histories distinguish separate group windows. |
| C4 | Ordered factories read bounds before the comparator, preserving authored option capture. |
| S1 | Removed the redundant `Partial` cast. |
| S2 | Corrected stale Index representation comments. |
| S3 | Restored concise public factory documentation. |
| S4 | Duplicate of C1; its independent constructor concern remains covered. |
| S5 | Duplicate of C3; unrelated getters stay unread. |
| S6 | Duplicate of C4, with raw grouped group-function → limit → offset capture and raw ungrouped offset → limit capture also verified. |

Raw factories still defer authored option reads until pipe construction.
Ungrouped constructors ignore an unrelated group getter. Ordinary compile-time
regressions supplement generated runtime receiving paths. These tests preserve
compatibility; they do not adopt a general arbitrary-getter side-effect law.

## Presence and traversal enforcement

The independent Index model sums its value weights again to predict each key's
consolidated multiplicity. Presence keys are exactly the nonzero sums; `has`
instead follows whether any nonzero value weights remain. Both APIs are observed
after every addition, and disabled reads retain their rejection contract.
Generated constructed histories reach cancellation with retained signed values.
No reference computation imports the production hash or prefix helper.

The original presence-guard mutant passed the older row-only owner. The expanded
owner rejects retaining a zero-total key at `presenceKeys`. Traversal compares
raw enumerated keys with modeled keys and retains ordered per-key reads. The
retired iterator wrapper's sole recorded mutant removed its delegated read;
its code disappears. All 17 pre-existing `get` mutants still target the shared
row traversal and must retain their kills in the final report.

## Readiness remains open

The complete final mutation audit is recorded below. Final paired runtime results
are 0.81x writes and 0.67x cold hydration on main c54b6f30b versus the source
digest above. Both JSON reports have 84 distinct configurations, with the same
seed42, scales100/1,000/10,000, index/write modes, Node24.19.0 and Apple M5 Max.
Both production bundles contain built entries and no workspace source modules.
The reports are separate artifacts; earlier timings are superseded.

The documented structural Index hash-collision defect was reproduced on this
source: with module initialization `Math.random = () => 0.5`, objects
`{id: 'item-51277', value: 51277}` and
`{id: 'item-90754', value: 90754}` both hash to `2650141082`. Adding each at
weight 1 under `k` yields only the latter at weight 2. The weighted structural
law requires both rows. This remains a confirmed open storage defect. The
existing collision-safe Index work is PR #2488, which is still open; its
existence is not an allowance for this PR's changed admission function.
No closure, allowance, or merge readiness is claimed for it here.


## Design grammar and required reach

The trigger is three or more reported gaps in a function. The preservation
relation remains the independent weighted relation at each graph drain, with
window size and support-lifetime index identity. For Index it is the weighted
value multiset, key existence, key enumeration, and derived consolidated mass
at each post-addition cut. No model begins to mirror production's sorted cache,
prefix buckets, or batch cutoff.

The parts are source support (distinguishes duplicate support and final removal),
rank selection (distinguishes rows before/inside/after bounds), remembered indices
(distinguishes a hidden surviving row from a removed/readded row), and independent
value weights (distinguishes a zero-total retained key from an absent key).
Consolidated presence is derived; it adds no model state. Observation completion
preserves the checkpoint when valid production throws. Work observations protect
cold comparison counts, extraction counts, tail comparisons and crossed ranks;
they do not prescribe opaque index strings or an exact internal cutoff.

A production-shaped incremental model was rejected because it would share the
same rank-update mistakes. The chosen recomputation model stays independent.
Pure membership comparison was rejected because it loses signed residue and
fractional-index identity. These are model-design comparisons, not a proposed
change to the adopted product laws.

Both TopK receiving paths retain their 100-history fixed/random campaigns.
Every required constructed state reaches 5/5 histories in each applicable unit;
the comparator-move construction supplies that state, while both constructions
supply mixed batches, occupied gaps, tail batches, reentry, hooks and accessor
receivers. Index keeps its 300-history campaigns. The final fixed generated
campaign reaches 193 consolidated cancellations and 21 cancellations with
retained signed values; randomized constructed histories enforce both states.
Key omission and zero-total retention are rejected by the same model/check,
not by separate expected answers.


## Final receiving and mutation audit

The existing owners now also check anti joins, ordered omitted options, grouped
size predicates, and contradictory-prefix rejection before incoming admission.
A separate factory owner is justified by its unique construction boundary:
completion, source-graph identity and public numeric operator IDs. It does not
copy weighted-output recomputation or freeze registration counts or ID sequences.
Required generated-builder reach is enforced, with missing-state controls.
Guarded seed/path replay passes for both the new factory boundary and the
Index invariant receiving path. No oracle framework file or dependency changed.

The final complete run is `a0ebf49929f2`, seed 409033, over all nine remaining
production source files, 19 oracle files and 505 mutants. It reports 485 kills,
8 survivors, 5 unreached, 4 agreement-only and 3 synchronous timeouts. There are
no production crashes. All 427 assertion kills from run `d045cb373163` remain
killed by the same stable keys. All 17 original `get`-body keys retain kills.
Six non-killed items affect stripped probes; seven belong to unchanged
`NO_PREFIX`, `getPrefix` or `ConcatOperator.run` units. They are accounted for
separately from changed-function obligations. The tool's 14-gap headline
includes those seven unchanged-function items and the seven items below.

No in-scope production mismatch found by these repairs is silently relabeled
as old behavior. The reproduced structural collision remains open as described
above. The cross-graph rejection promise is also awaiting a maintainer decision.

### Exact remaining changed-function anchors

The following records are open. Descriptions of permitted output or unreachable
premises are evidence for a decision, not claims that the gaps are closed.

#### operators/topKState.ts:M62

`src/operators/topKState.ts:116` — `survived`.

The mutant changes the tail check from <0 to <=0. A zero result requires equal row keys after the authored comparator ties. Installed and newly-positive rows cannot share that key under keyed support. NaN is explicitly ordered by compareKeys; ±0 are the same Map key. The current histories do not infect this predicate. Keep the needed append/merge fast path; do not fabricate duplicate installed support to make a witness.

Stable key:

```text
src/operators/topKState.ts#TopKState.flush:binary-swap:if ( tail && insertions . every ( ( entry ) => compare ( tail , entry ) < 0 ) ) { for ( const entry of insertions . sort ( compare ) ) sorted . push ( entry ) } else { sorted = sorted . concat ( insertions ) . sort ( compare ) start = 0 const probing = typeof process === `undefined` ? false : process . env . NODE_ENV !== `production` probing && ( globalThis as { __oracleProbe ? : ( name : string , condition : unknown ) => void } ) . __oracleProbe ?. ( `db-ivm#topk-occupied-merge` , this . #sorted . length > 0 ) }~2
```

#### operators/topKState.ts:M103

`src/operators/topKState.ts:166` — `survived`.

The mutant changes which end uses successive versus midpoint allocation. Current histories still observe ordered opaque indices and stable surviving indices, while newly allocated strings may differ. Exact allocation layout is not a promised output. Key-length/allocator work is not established by these value checks. This is a candidate representation alternative, not an assertion kill.

Stable key:

```text
src/operators/topKState.ts#TopKState.#index:binary-swap:const at = upper === null ? from : from + ( ( to - from ) >>> 1 )
```

#### operators/topKState.ts:M113

`src/operators/topKState.ts:206` — `timeout`.

Known pinned CLI limitation: this mutation synchronously loses loop progress. The external timeout detects it; no semantic kill is claimed. The installed design skill says breakage laws are not implemented and forbids adding driver timeouts for this case.

Stable key:

```text
src/operators/topKState.ts#TopKState.#difference:if-true:if ( rank >= skipStart && rank < skipEnd ) rank = skipEnd - 1 else emit ( this . #sorted [ rank ] , result , weight )
```

#### operators/topKState.ts:M115

`src/operators/topKState.ts:206` — `timeout`.

Known pinned CLI synchronous-loop limitation, as for M113. The original loop is retained. This timeout is not reported as an assertion kill.

Stable key:

```text
src/operators/topKState.ts#TopKState.#difference:binary-swap:if ( rank >= skipStart && rank < skipEnd ) rank = skipEnd - 1 else emit ( this . #sorted [ rank ] , result , weight )
```

#### operators/topKState.ts:M117

`src/operators/topKState.ts:206` — `timeout`.

Known pinned CLI synchronous-loop limitation, as for M113. The original loop is retained. This timeout is not reported as an assertion kill.

Stable key:

```text
src/operators/topKState.ts#TopKState.#difference:binary-swap:if ( rank >= skipStart && rank < skipEnd ) rank = skipEnd - 1 else emit ( this . #sorted [ rank ] , result , weight )~3
```

#### operators/orderBy.ts:M20

`src/operators/orderBy.ts:50` — `survived`.

The mutant changes the default comparator from < to <= after a strict-equality return. Homogeneous numeric/string sort values do not distinguish those predicates there. Coercible unequal objects or mixed coercible types raise a separate default-order law question; no expectation was invented solely to kill this mutant.

Stable key:

```text
src/operators/orderBy.ts#orderByWithFractionalIndex:binary-swap:if ( a < b ) return - 1
```

#### unary-operator.ts:M8

`src/unary-operator.ts:53` — `survived`.

Different-source-graph construction is absent from the admitted factory histories. Existing guards reject it, but no documented external promise was found. A maintainer decision was requested before adopting rejection as a new tested compatibility law.

Stable key:

```text
src/unary-operator.ts#binaryOperator:if-false:if ( stream . graph !== other . graph ) throw new Error ( `Cannot ${ operation } streams from different graphs `)
```


The three scalar/allocation survivors and three synchronous-loop outcomes need
an explicit anchored disposition under this repository's gap policy. No
allowance has been granted. No new row, scheduling or coercion law is adopted
by documenting them. Current readiness is **not ready** pending these decisions,
the collision disposition, and final pushed-head CI.


## Final local verification

After every oracle repair above, the complete IVM suite passes 1,555 tests in
60 files with no type errors. The DB receiving suite remains 2,450 passing
tests in its five files; production has not changed since that run or the
0.81x/0.67x benchmark. Explicit typecheck and changed-file lint pass. The
primary budgets, fixed seeds and prior assertion kills remain. No source or
lockfile dependency changed for installation recovery.

The final new graph and fault properties replay through the repository's
guarded seed/path runner. TypeScript checks the oracle sources. The supplemental
constructor compile regressions remain ordinary tests. A fresh reviewer found
the graph construction reach omission; the subsequent WeakMap-bound state
comparison and missing-state calibrations repair it. No registration count or
ID-sequence law was introduced.


The publication lint gate required marking the unused public options key type
parameter as `_K`. Its position and type default stay unchanged. The before/after
TypeScript transpilation is identical JavaScript (SHA-256
`4684565c0746cb24176f0fb0fb1eb2f3184309bd892434151ffbbf9cd1617e1a`).
Only that erased parameter spelling differs from the benchmarked source. The
publication source digest is `5c8b80f22b07e4c4f9c7bc3d34531a2db1a2f61544cdc6fe969ed4841f2569a7`.
No runtime result or mutation decision changed with this lint repair.


## Publication verification at 1db00938c

The pre-commit style check also sorted imports in groupedTopKWithFractionalIndex
and orderBy. This corrects the preceding statement that only an erased type
parameter changed. A controlled before/after source bundle is byte-identical,
SHA-256 `3230d7b28c35fde108bf1f7c524408df629aad3105e072aac0b29bac754ccfb4`.
The exact shipped-size command was rerun on this commit: package -139/-147,
complete typical app -19/-54 gzip/Brotli bytes, unchanged from the measured
implementation. Final source SHA-256 is `a2c950128a1deb881189ea294a5d1ade670a90e7570ae88ffe07356badbe4140`.
The source functions and stable mutation keys are unchanged by import sorting.

This record judges implementation commit `1db00938cdc11f8d58f032d69c6b27926b877d35`
and the same production source in the following documentation-only commit.
The known collision and the anchored choices above remain open. CI success
will not grant those decisions or establish merge readiness by itself.


## Maintainer decisions and structural closure after b078fe075

This addendum supersedes the pending-decision status above. Decision by Kyle
Mathews (GitHub KyleAMathews), 2026-12-01: different-graph concat/join calls
are programming errors and must throw. The reproduced structural Index hash
collision is deferred to PR #2488. That deferral covers the named collision;
it does not waive the six remaining TopK/default-order outcomes. Those require
closure before merge.

The existing factory owner now generates different-graph calls between valid
same-graph calls and finalizes both graphs. Its independent model predicts
admission from graph identity. All three original property IDs, seed 409034,
100-history budgets and old grammar remain. New constructions require actual
concat/join rejection and subsequent valid same-graph construction, including
fresh constructions inside the generated campaigns. Each required construction
reaches its state on all five bases in both campaigns. The fixed generated
admission campaign observes 34 concat and 31 join rejections per 100 histories,
with ten and five successful follow-ups. Permanent wrong-acceptance and
missing-state calibrations reject the affected observation.

Targeted run `81d64278e234`, seed 409034, kills all four selected unary factory
mutants, including original M8 under `cross-graph factory rejection`. The
80-test owner, IVM typecheck, lint and guarded seed/path replay pass. This
strengthens an oracle over correct production; no production RED is expected.
It does not prescribe registration counts, ID sequences or rollback after
rejected construction.

The TopK tail route now sorts its pending run and recognizes append through
the existing rank search. New fractional indices always use midpoint allocation.
The move helper traverses the before/after portions monotonically, preserving
the earlier handling of reversed and non-finite bounds without rewinding its
loop cursor. These are representation/control-flow refactors under unchanged
window, support-lifetime index and crossed-rank work laws.

Before integration, flush/index run `c5746b73255f`, seed 409033, kills every
non-probe mutant in those two changed functions (35 and ten). All 119 shared
previous TopKState assertion-kill keys remain killed; all seven new keys are
killed. Move-helper run `ed533b7bd998` kills all 13 rewritten-helper mutants
at the laws, without a timeout. The old three rewinding-loop keys disappear.
A 38,025-case finite bound comparison finds no old/new output difference.
Independent tail/index review additionally checks 228 public histories, 1,596
graph checkpoints and 342 comparator-triggered moves on both versions. The
move component of that review is explicitly self-review.

The integrated root suite passes all 1,587 tests in 60 files, with no type
errors. The combined full mutation, size and runtime gates are still pending;
scratch component sizes and timings are not final evidence for this source.

CodeRabbit review 6138146134, inline 4759468776, correctly identified stale
coverage-map wording that excluded presence after describing its comparisons.
The entry now states that enabled and disabled presence are covered, while
compaction and structural payloads remain outside the Index refinement owner.
This is a documentation repair; no oracle comparison or limit is weakened.

### Existing sorting decisions and additional counterexamples

The maintainer directed this work to follow previous sorting decisions rather
than adopt a new global ordering rule. The #957 changelog promises row-key
tie-breaking for equal ORDER BY values. The #2116 confirmed-fixes record
promises source-key conservation across mixed number/string domains and
explicitly declines a global mixed-kind precedence. Its later review records
that public comparison is not transitive across all mixed JavaScript values.

A default-order probe with inserted values `1`, `'1'`, and `0` shows a
wrong-key deletion. Equal-time Date objects expose the same lookup defect.
Changing only lookup is insufficient: after inserting `['2', 0, 2, '10']`,
deleting the first two keys, and adding a 16-row mixed batch, sorting retained
rows together with incoming rows can invert retained fractional-index bounds.
These are open production findings, not an allowance or a mixed-order policy.
The next oracle extension must reject both families before production repair.


### Integrated structural mutation result

Complete run `4741657b8ffb`, seed 409033, judges nine source files with 19
oracle files and 503 mutants. It reports 489 semantic kills, zero production
crashes, zero timeouts and eight gaps. Six probe-code outcomes are accounted
for separately. Seven gaps remain in unchanged NO_PREFIX/getPrefix/concat-run
units; the only changed-function gap is the default comparator's original M20.
All 470 previously killed keys still present in the refactored source remain
killed. Fifteen former keys disappear with the replaced code. The rewritten
TopK functions introduce no unclosed production outcomes. This is intermediate
evidence before the additional default-order membership repair.


## Default-order repair under the existing sorting decisions

Main advanced to `8b9d36e75218bddddc017a68fec2f6d2ba9313b3` (Supabase
adapter); normal merge `c8f0f83944ce65b32db6a8817ee632a07f01e5c5` introduces
no IVM or core production change. The oracle-only extension ran on that exact
committed implementation before either default-order repair. Fixed seed
409033 rejects keyed membership at input 3 and equal-time Date selected-row
order in both existing wrapper variants: three named-law RED failures, no
type errors. The previous scalar tie-policy proposal was not adopted.
The tests follow #957's row-key tie rule, established same-type Date value
order, and #2116's separate key-conservation promise without mixed precedence.

The existing owner adds a separate default receiving property, sharing the
unchanged signed-support grammar, model and comparisons. It covers six
extraction families through ungrouped and one-group ordered factories: numeric
strings, cyclic scalars, equal-time Dates, boxed numbers, non-finite numbers
and nullish/scalar values. Each run includes deletion before an occupied bulk,
a later bulk mixed with retractions, and final draining. Every continuously
supported key retains its remembered index at each graph cut. Mixed-value
relative order remains unconstrained. Existing typed-key histories, old
probe prediction, budgets, fixed seeds, constructions and comparisons remain.
A same-reference sort-key receiver also protects identity ties without coercion.

The independent review found three enforcement gaps in the draft extension:
missing lifetime anchors, an insufficient deleted-prefix/bulk grammar, and
trace-only reach checks incorrectly applied to a probe-bound state. All three
were repaired before the final checkpoint. The separate default property keeps
the original probe and prediction intact. Its source-Map membership and
metamorphic retained-index comparisons do not import the default comparator.

Production sorts only incoming rows, merges through monotonically advancing
old ranks, and preserves the installed rows' relative order. Binary search is
still the normal deletion lookup; when comparison points to another key, exact
key identity selects the requested row. The default comparator now returns
zero for equal-time Date values instead of reporting both directions positive.
The cold append route needs no empty-state exception: sorting incoming rows
separately avoids the earlier push-and-sort capacity regression.

GREEN: 1,673 tests in all 60 IVM files, and 2,450 tests in the five real DB
ordered/pagination/includes receiving files; no type errors. Changed-file lint
and the mangle-cache guard pass. The default owner reaches 130 histories per
receiving path in each campaign, including six five-base constructions and
100 generated histories. Per-family fixed/random counts for each path are
34/30 numeric strings, 20/19 cyclic scalars, 23/19 equal Dates, 13/17 boxed
numbers, 17/22 non-finite numbers, and 23/23 nullish/scalar values. Direct
property/seed/path/unit replay passes.

Complete native run `d6a61c3198c6`, seed 409033, reports 507 semantic kills
of 521 mutants, zero production crashes and eight gaps. All 479 shared prior
assertion-kill keys remain killed. Original default-comparator M20 now fails
equal-time Date selected-row order at input 2. Seven gaps concern unchanged
NO_PREFIX/getPrefix/concat-run units. The eighth deletes a merge-loop body
that also advanced its cursor, causing a synchronous timeout. Cursor progress
now lives in the for-loop update, independently of publication. Targeted run
`27905c05e514` kills all 12 merge-route mutants, including that body deletion
at `complete leading prefix at large mixed batch`, without a timeout. A final
combined full report remains required.

Authored regression run `c7321fe83974` kills all three original-defect reverts
with no production crash or gap: old comparator fallback fails Date order;
re-sorting retained rows fails legal completion after cyclic-prefix deletion;
and deleting by comparator position fails cyclic-value membership. These are
self-generated regression reverts, not independent held-out challenges. Their
exact find text was refreshed for the final for-loop form for the combined run.

The official size command against main 8b9d36e75 reports package -88 gzip/-55
Brotli and complete app +22 gzip/-31 Brotli bytes at this intermediate source.
This does not meet the final app gzip requirement. Scratch timing screens are
promising, but final paired runtime and size gates remain open. No final merge
readiness is claimed at this checkpoint.

### Older-issued failure debt: shared-oracle adoption, 2026-12-05

This append records the reviewed head `ca7fa70cdef4408a4216c1b7ae689e0cd4a9983d`
plus the existing dirty integration state and the test-only adoption below. It
preserves the earlier checkpoints. The existing
`ordered-loader.resumed-repair-failure` property now varies a prior
`truncate; replaySucceeds` prelude. An acquisition issued before that prelude
can fail after the current replacement starts and still raise full-source
repair debt. The law and its authority remain ARCHITECTURE.md, “Ordered
requests, continuation, and recovery”: a pre-reset request failing without
abort can raise debt, and a superseded failure cannot erase staged work. No
production, oracle-framework, or public receiving-path contract changes.

CodeRabbit review 6206681939, inline 4813840749, proposed counting a later
failure only when its issue truncate generation matches the replacement's.
An executed controlled witness disproves that proposed predicate: replacement
request 6 starts at clock 8 in generation 1; request 1, issued in generation 0,
fails at clock 9; replacement success starts the owed full-source request 7 at
clock 10. The published comparison accepts it. The proposed equality creates
six semantic false positives among 193 diagnostic histories. The older-issued
failure's `failedTruncates` is 1, so issue and failure generation remain
distinct facts. Same-generation superseded failure debt remains required.

The retained exact history is a fixed input to the property's existing
resolver, model, production driver, and check. A randomized construction
preserves that causal order while varying width 1/2, installed rows 1/3,
offset 0/1, and failure selection. The original same-generation fixed history,
construction, calibration, 100-history run budget, seed 792273022, and all
broader owner budgets remain. The older-generation declared reach requires a
later failed acquisition from an older issue generation and no same-generation
later failure. The shared check requires both reach states when the authored
resolved plan starts with the truncate/replay prelude; production observations
do not decide whether that requirement applies.

The added bound calibration removes only the older-generation reach
observation, retaining generic newer-failure reach. It must fail the shared
check at `older-generation repair failure reach`, checkpoint `replacement
repair settlement`. Disabling only that new requirement makes the calibration
fail because the check passes its wrong observation. The pre-existing
missing-failure calibration remains bound to the same-generation construction.

Private published-source validation passes all 17 selected tests. The proposed
issue-generation predicate fails eight routes at
`ordered-source-loader-state-oracle.test.ts:obsolete-step`, including the exact
fixed history and both constructed and generated campaigns. The wrong
older-state-enforcement control fails its one selected calibration. A private
reach recorder observes all 16 width × rows × offset × failure-selection
combinations across 127 prior-truncate traces, with neither state missing.
These are finite observations, not bounded exhaustiveness or a universal proof.
The generic possibility that some unidentified later failure masks a real
obsolete step remains unestablished. A separate original stale-step guard
removal is rejected by the existing original neighbor; this later-debt family
alone does not distinguish that mutant. No general checker-sensitivity or
production bug-class closure claim follows.

Shared adoption uses the supported package CLI from `packages/db`:

```sh
pnpm exec vitest run tests/query/ordered-source-loader-state-oracle.test.ts --coverage.enabled=false --typecheck.enabled=false --maxWorkers=1
```

All **178 owner tests pass** on the current integration source. Each unchanged
broad authority campaign executes 10,000 histories. The directed fixed campaign
reaches generic later failure in 100 generated histories and older-generation
failure in 62; its older-generation construction reaches both states in five
bases. The random campaign records 100 and 46 generated reaches and five
constructed reaches. The same-generation constructions each reach five bases.
Both bound calibrations pass. `pnpm lint:changed`, focused ESLint for the owner,
`pnpm exec tsc --noEmit -p packages/db/tsconfig.test.json`, and the targeted
`git diff --check` pass. The one-worker owner run takes 14.725 seconds; its
receipt fixes the command, working directory, multiplier 1, and exit 0.

The adopted test SHA256 is
`d4073293c8aa7a4fc1306b007c4f0a79c1e8565dcae97e476a6467cd4437108c`
(previously `64705a8c38d013a4ccdd54e6aacd9fef1649a23c1831e9ad4a326852d46a259d`).
The current integration loader remains
`fe0ff85ea9b4ff9a377f5002905598d3505c9a1b241230b6d88f8a44923165a2`;
the architecture remains
`37f8d2522cb5fdc6ffc7d68dc6a8be815fdcb9a55ef5b56e292c27cde11f4a4c`.
Before/after manifests show only the intended test change among the loader,
architecture, direct support modules, oracle config, and package test config.
The private published loader used for the reviewer-predicate experiment is
separately `dd7455fdbafc4da98422763581968588530f84df9d1cd5a52b6cc573eb453d74`;
that private evidence does not replace the complete current-source owner run.

The exact adopted patch is
`/tmp/2501-coderabbit-generation-evaluation-1205/existing-family-bound-state.patch`
(SHA256 `567a81a7dff0a0c49ea98f923a35ac3b72695b44f118c6a5fe97542dcddff428`).
The lossless R1–R5 ledger, raw review, private controls, and hashes are retained
beside `report.md` in that directory. Current-source logs, command receipts,
pre-edit snapshot, and manifests are under its `shared-adoption/` directory.
No production mutation-gap result is claimed for this test-only strengthening;
the core mutation gate and whole-PR readiness remain separate.

For the applicable oracle requirements: ORC-001/002 reuse the documented law
and external request ledger; ORC-003/009 keep the existing literate roles and
map the new reach to request issue/failure generations; ORC-004 reconstructs the
exact witness, distinguishes the prior-truncate axis, covers the stated 16
combinations, and keeps the authored prelude structural rather than admitting
an older-generation construction without truncate/replay. ORC-005/013 compare
the current replacement settlement and preserve the same-generation neighbor;
ORC-006/015 have the predicate and missing-state controls with enforced
constructed reach. ORC-007 retains fixed/random campaigns and recorded replay
coordinates. ORC-010 retains the shared failure and cleanup machinery;
ORC-016 retains fixed inputs without separate expected answers. ORC-008 adds
no reference-model state, ORC-011 has no new shared-semantics hypothesis, and
ORC-014 makes no new real-provider claim. This append supplies the
source-bound ORC-012 evidence; it is a strengthening of the existing controlled
law, with no new law or model-design trigger.

During closeout, the separate sealed Supabase test-only commit
`2a407afa9a21cc8fbb693dda900d0fa1a2f3ce2a` advances HEAD metadata. It changes none of this
owner, loader, architecture, or direct-support hashes; the executed evidence
remains tied to the recorded file content rather than a whole-commit claim.
