# TopK main integration and review

The entries below are source-bound historical evidence. The
[2026-12-07 scope split](2026-12-07-topk-scope-split.md) preserves independent
work separately and describes the current retained composition. Earlier broad
measurements and mutation results do not establish that composition's results.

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

## Review 6142096667 and the next integration checkpoint

This entry judges `ded364195c89570e52834ae8b04f35748bfceda0` plus the
subsequent reviewed Index, Reduce, ordered-factory and size changes, before
the PostgreSQL count revision and before main `eac952d18` is integrated.
It supersedes the earlier intermediate size and mutation status, not its
recorded historical measurements.

The review's additional ungrouped-options finding is confirmed. An extra own
or inherited `groupKeyFn` must not change the ungrouped entry point's global
window into per-group windows. The existing support-window owner adds both
receivers. Its oracle-only root run fails two named comparisons before the
repair; all 238 owner tests pass afterward. Binding the concrete constructor
at each public factory retains shared pipeline construction and the original
option getter order and capture. The previous factory already read the extra
group getter; dispatch, rather than reading that getter, was the defect.

The Infinity predicate-size finding is also confirmed under the former raw
numeric contract. The extended owner fails 52 named comparisons before the
empty-window repair, then passes. This is historical evidence: the subsequent
PostgreSQL decision rejects explicitly authored infinite counts instead.

The comparator-failure mechanism is accurate, but continued use after a
throwing comparator is not an adopted recovery promise. Both the former and
current operators propagate the exact thrown value and publish no failed-batch
message. The former implementation also loses a failed insertion if the caller
attempts continuation. The maintainer's crash-only decision requires propagation;
it does not require retries, rollback, or a new graph lifecycle. No terminal
graph flag or resumability guarantee is claimed.

The Reduce source-world owner independently recomputes weighted, multi-output
reducers, including duplicate outputs, signed zero, NaN, output retention and
removal. The existing singleton owner retains its 1,000-history fresh campaign
and adds fixed seed 409033, primitive and NaN receiving paths, and a relative
Map-allocation comparison between one and two singleton groups. Genuine support
changes exercise callbacks; legal no-op elision remains allowed. Typed value
recording and bound omission calibrations repair the review's four checker and
premise gaps. The independently reviewed patch passes 26 tests on old and new
production; the no-op-elision control passes ten. Partial run `e467d0ff899f`
kills all four targeted mutants.

Complete pre-integration gap run `2ebe5a0df263`, seed 409033, judges 11 sources
with 19 oracle files and seven authored mutants: 590 outcomes, 572 law kills,
and nine gaps **including** two crashes. The nine are three survivors in
unchanged `NO_PREFIX`/`getPrefix`, four unreached `ConcatOperator.run` mutants,
and two unchanged `reduce` factory crashes. Three unowned warnings and six
probe-only outcomes are separate. No gap belongs to a function changed at this
checkpoint. Against run `1c97cb272f2e`, all 514 shared prior kills remain;
against the old exact Reduce run `9c2d26b85570`, all 58 shared prior kills remain.
Rewritten or relocated keys are not counted as retained keys. This classification
does not grant allowances for unchanged functions and is not the post-merge
mutation result.

At this checkpoint all 1,847 tests in 60 IVM files pass with no type errors;
changed-file lint passes. Official size against main `8b9d36e75` is package
−129 gzip/−68 Brotli and complete typical app −28/−41 bytes. Those figures
exclude the PostgreSQL revision and the later main integration. The earlier
84-case runtime measurements are not final evidence for this source.

### PostgreSQL count decision

Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-01: follow PostgreSQL
for LIMIT and OFFSET. Convert each supplied count independently to an integer,
rounding nearest with decimal half ties away from zero; reject NaN, infinity,
bigint overflow and negative converted counts. Omitted LIMIT means unlimited;
omitted OFFSET means zero. This revises the former raw absolute-rank negative
offset rule and resolves the fractional-window question. PostgreSQL's
`transformLimitClause` coerces to bigint, `numericvar_to_int64` rounds, and
`recompute_limits` rejects negative converted counts. The proposed fractional
rank-interval alternative was not adopted. Oracle-first implementation and
receiving-path verification remain pending at this entry.

## Integration with main eac952d18

Normal merge `0f3f198cb` integrates main `eac952d18b4f6954c272a0544d9cc3c845ffdaa7`,
including PR #2488. Its collision-safe Index, hashing changes, immutable read
snapshots, atomic promotion and stronger oracle properties remain. The earlier
collision deferral is now addressed by that upstream implementation and its
receiving tests. This branch retains its independent key/presence enumeration,
zero/cancellation reach and contradictory-prefix admission check. That check
rejects main's missing guard in seven named comparisons before the guard is
restored; the merged owner then passes all 219 tests. Initial parse/selection
setup failures are not counted as RED evidence.

PR #2488 also removes operator IDs and their constructors' ID argument under
the maintainer's explicit decision. The factory owner's numeric-ID judgment
and its 100-history budget retire with that removed production API. Its two
remaining properties retain their budgets, fixed seeds, generated histories,
completion, source-graph, cross-graph and post-rejection checks: 54 tests pass.
The compiler and constructor regressions use the new signatures. IVM typecheck
and changed-file lint pass before the normal merge commit.

Restoring the reviewed work after the merge deliberately keeps main's newer
Index implementation rather than the superseded scratch Index reduction.
Official size before PostgreSQL source changes now compares against the new
merge base: db-ivm is **+224 gzip/+159 Brotli**, and the complete typical app
is **+381/+403 bytes**. Main absorbed earlier shared reductions, so the old
negative results do not establish the current requirement. Further production
reductions and the final size, mutation, runtime and CI gates remain open.

### Ordered-loader CI oracle repair

CI run 46768650423, job 143076033740, reports
`ordered-loader.request-authority`, seed 792273022, path
`4180:0:1:1:1:19:18:23:23:27:27`. The source and owner match across the
former base, reviewed PR head and new main. An independently instrumented real
loader records replacement request 5 at clock 6, a superseded finite request's
failure at clock 7, and a full-source request at clock 8. The architecture
requires the latter read: the later failure raises full-source repair debt.
The former classifier instead treated that read alone as evidence that the
resumed request was obsolete.

The repair uses existing issue/failure timestamps to distinguish new repair
debt from an obsolete continuation, preserving the named architecture laws
and their checkpoints. The original CI replay passes. A directed family in
the existing owner varies window bounds, installed rows, failure selection and
generated suffixes; each campaign reaches its required state in 100 generated
histories and five constructed bases. Its 11 tests include a bound calibration;
the former checker rejects the same family at `obsolete-step`. Removing the
original production stale-step guard still fails that checkpoint with the
repaired oracle. All 172 isolated owner tests pass, including both unchanged
10,000-history campaigns. Final targeted TypeScript and ESLint report no errors.
No loader production or oracle-framework code changes for this repair.

### PostgreSQL integration validation checkpoint

At local merge commit `0f3f198cb` plus the PostgreSQL work, the cold IVM gap
report run `fb3f9ad77a70` (seed `409033`) completes with 666 mutants: 652 law
kills, six probe-only outcomes, six gaps in unchanged functions and two
unchanged unowned warnings. A function-body comparison against main finds 441
functional kills in changed functions and no functional gap there. All 431
shared prior kills, and all 58 shared exact Reduce baseline kills, remain
killed. All 14 authored controls are owned and killed. Detailed source-bound
classification is retained in `/tmp/2501-post-pg-gap-audit.md` and its JSON
companion. This result establishes neither package-wide gap freedom nor final
runtime or size readiness.

The first full DB suite completed 402 files and 57,514 tests: 57,509 passed and
five failed. The failures were an obsolete ordinary negative-offset
expectation, two replay-registry checks missing the new campaign IDs, the
frozen error-site catalog's removed validator entry, and its generated error
page. The ordinary test now asserts PostgreSQL rejection without changing the
settled window, and its complete 121-test file passes. The supporting metadata
and generated documentation are corrected separately; these repairs change no
production rule, oracle comparison or run budget. Their targeted validation
does not replace the remaining core gap and final integration gates.

The optional daemon evidence cache failed while serializing its store after
an earlier IVM campaign. A documented cold invocation completed without that
cache. No installed package or framework file was changed. An upstream issue
draft remains local pending the user's answer about publication.

The subsequent core cold run (`/tmp/2501-pg-core-gap-r3`, seed `409033`)
encounters a distinct capture defect: suite-level `afterAll` assertions write
to a digest already finalized by the previous test. Seven of 122 oracle
baselines and one ordinary baseline fail outside their tests with
`ERR_CRYPTO_HASH_FINALIZED`. A single-worker control isolates the installed
capture setup: all 97 lifecycle test bodies pass, then its aggregate suite
check fails; removing only the capture setup lets the same suite pass. The
unchanged virtual-row-fields input owner also passes all 4,908 ordinary tests
and reproduces the failure through the documented gap CLI. The core run was
stopped and supplies no complete mutation-closure result. No test was weakened
and no framework file was changed.

Read-only upstream checking found existing issues for both defects.
[Oracles #188](https://github.com/TanStack/oracles/issues/188) remains open for
the finalized hash. [Oracles #179](https://github.com/TanStack/oracles/issues/179)
is addressed by merged [#314](https://github.com/TanStack/oracles/pull/314),
commit `bbd961d6cd0973776d939a8c86174aa9473e50d6`. No duplicate issue or
dependency upgrade was made. The current pin remains `b3dbde0`; a newer pin
alone does not resolve the open hash-lifetime defect.

### Final live correctness checkpoint after constructor and hook repairs

The PostgreSQL receiving record now includes raw `BaseQueryBuilder` list and
singleResult constructors. Their generated histories reject the unchanged
initial-window implementation in twelve checks; independently normalizing each
count before the fixed cap passes. Restoring that exact implementation in a
fresh source copy fails six checks per receiving path. These observations also
preserve caller-authored counts/source identity and provider demand on refusal.

The existing TopK support-window owner now replaces and restores the raw
prototype hook before and after construction, through raw and grouped paths.
Its former dynamic lookup fails 72 registered checks. Capturing the original
implementation passes the 107 selected checks and all 3,913 IVM tests. Four
required receiving states each reach five constructed histories per campaign;
the original 100-history budgets and seed 409033 remain. Original-source,
raw-bypass and grouped-dynamic controls fail the intended shared comparison.

The full live DB run passes all 402 files and 57,676 tests. The retained
904-file source/test manifest shows no drift during that run. Final cold IVM
report `70fe39e5ac66`, seed 409033, completes with 669 mutants: 655 law kills,
six probe-only outcomes, six gaps in unchanged functions and two unchanged
unowned warnings. Changed-function scope contains 444 functional kills, six
probe-only outcomes and no functional gap. All seventeen authored controls
are killed through named laws. All 646 previously killed shared keys from the
post-PostgreSQL report remain killed; six retired keys belong to the replaced
dispatch expressions, and all nine new keys are killed. The read-only audit
is `/tmp/2501-post-r12-gap-audit.md` with its complete JSON companion.

This checkpoint does not satisfy the complete performance/size gate. Four
scratch compositions pass 7,441 receiving tests each, and both composed IVM
designs pass all 3,913 tests, but the complete app remains larger than main.
The best measured app Brotli composition is still +300 gzip/+265 Brotli bytes;
none has been adopted. The more aggressive optimizer copy relocation also
has measured differences for post-compilation clause edits and derived-array
iterators, without an adopted rule selecting those outcomes. Those remain
explicit design questions, not declared fixes or silently revised oracle laws.
The core mutation report remains blocked by upstream oracles #188. Final
runtime evidence, negative compressed weight and current-head CI readiness
are still required before publication or merge.

### Production benchmark of the live PostgreSQL implementation

The subsequent complete 84-case benchmark compares main `eac952d18` with
`0f3f198cb` plus the frozen PostgreSQL and hook repairs. Both packages use
verified fresh minified distribution builds. Each case uses 100 writes,
20 warmups and three fresh-fixture repetitions, with baseline then candidate
run sequentially. The source/test manifest has no drift. The reports and
their hashes are retained in `/tmp/2501-pg-current-bench/provenance.json`.

The comparison gate passes: overall per-case geometric means are 0.97 for
median write time and 0.91 for cold hydration. No write exceeds the
significance thresholds; cold hydration records three improvements and zero
regressions under the benchmark's absolute/relative thresholds. Unindexed
10,000-row ordered-list loads improve by 44–57%. Small individual timings
remain noisy; the result does not promise every case is faster. No scratch
reduction is included, so future adopted refactors still need their own final
runtime comparison. Compressed negativity and the core mutation report
remain unresolved.

### Integrated production reductions: correctness and size checkpoint

The conservative pending-Map TopK composition is now applied to the working
tree. It shares ordered-window execution, query compilation and field-proxy
setup, combines optimistic row state, removes projection wrappers and shares
SortedMap search. It preserves the original compiler container-copy phases
and raw-hook dispatch. The slower serializer and repeated-overlay-scan
prototypes are excluded.

The adopted source passes all 61 IVM files and 4,000 tests, and all 402 DB files
and 57,676 tests. The same 904-file source/test manifest remains unchanged
through both runs. IVM and test-inclusive DB typechecks pass, as do
`pnpm lint:changed` and `git diff --check`. Logs are retained under
`/tmp/2501-live-adopted-*.log`; the source manifest is
`/tmp/2501-live-adopted-source-test-manifest.json`. The earlier full benchmark
does not cover these additional production reductions.

The actual-checkout `pnpm size:compare --packages db-ivm,db --files` reports
combined package savings of 131 gzip and 116 Brotli bytes against `eac952d18`.
The complete app, including its lazy chunk, is 96,901 gzip and 86,468 Brotli
bytes: 6 bytes smaller in gzip and 150 bytes larger in Brotli. The app target
therefore remains unmet. The report is `/tmp/2501-live-adopted-size.log`.

Independent measurement calibration reproduces every output byte, generated
chunk filename and metafile for 42 package/scenario outputs at the actual
checkout paths. Candidate screening retains those module paths and supplies
only alternate built-module contents. This avoids treating filename-dependent
Brotli differences between scratch checkouts as source savings. The final
official size command remains required. The cold IVM mutation comparison,
final runtime comparison, app Brotli reduction and core report affected by
oracles #188 remain outstanding; this checkpoint is not a readiness verdict.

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

### Small-flush native-return and retention oracle adoption

The existing support-window owner now exercises 1..15 authored rows per group
under the same adopted signed-support, selected-size, immediate four-argument
native-return and retained-index laws. Graph-result exposure through an own
`Function.call` property remains optional and measured. A separate controlled
result receiver is armed before setup and records native output before later
work can repair it. Typed fifth-argument calls supply setup only; this adds no
fifth-return law or allocator policy.

The exact four-file test/config/replay patch is
`feb09ac1f259d18ee5304aae7e6c95e985b26479b3be58da1e4d5b721f4dcddb`.
Its adopted owner is
`f20707fc31eb4524fcd14f349242909cd4b7e367fc0f6d92da69f7915bbbd501`;
the shared model/driver companion is
`fad80fa4768fb51bd1b794380b021b27cb5b681a87fa8a7d2a5e907784bf9906`.
All **5,938** original registration names remain; **283** registrations belong
to the two added small-history properties. The original owner prefix is exact
except two imports. Original laws, generators, construction order, seeds and
budgets remain. Each new property uses 100 histories and seed 409033 in fixed
and random campaigns. Raw/grouped hiding/reopening and retirement/readmission
constructions each reach five histories in both campaigns. A changed index
after retirement is observed, not required as an allocation choice.

On unchanged production state `a2fcee5f` and operator `91cb3fcb`, the final
sources pass **6,221/6,221** package tests with no failed or skipped tests,
plus types, strict lint and formatting. All 32 sealed IVM production hashes
match the current shared source, and before/after seals preserve the final
test/config hashes. These are accepted-source results, not borrowed candidate
results; this historical baseline has no all-source executed-transform receipt.

Allowed dispatch-only `Reflect.apply` and immediate-setup controls each pass
283 checks. A delayed native-result control, repaired before graph publication,
is rejected at native return. An index-only corrupted native return that the
old checker accepted is now rejected by continuity at the completed bulk cut;
authored zero support ends the old anchor before readmission. Native-return
deltas are not added twice to the graph relation.

Raw requests, sources, logs and results are retained under
`/tmp/2501-entry4-small-map-drain-1205/`: the accepted baseline is
`retention-v3-baseline-full-completion.json`; static receipts are
`retention-v3-baseline-{types,lint,format}-completion.json`; reach is
`retention-v3-baseline-small-REACH.json`. Control receipts are
`retention-v3-allowed-dispatch-small-control-completion.json`,
`retention-v3-allowed-immediate-setup-small-control-completion.json`,
`retention-v3-delayed-small-native-return-repaired-before-cut-control-completion.json`
and `retention-repaired-index-calibration-completion.json`.

The final independent review approves this exact patch in
`/tmp/2501-v3-oracle-shared-adoption-1206/FINAL-SOURCE-REVIEW.json`, SHA256
`be74e57f643550623637a3752efd72acfe2123c9c5ddbe8cb5a3e7729359fad2`.
It inspects the source and existing execution evidence; it does not claim an
independent rerun. Shared adoption changes only the four test/config files and
this evidence appendix. No new SUT or lint run accompanies the shared apply.

Limits remain finite numeric keys, scalar payloads, ordinary-array fixtures
and bounded callback histories. Arbitrary prior prototype accessors, proxies
and provider/framework transfer are not established. This supplies no canonical
mutation-coverage, production performance, compressed-size or whole-PR
readiness claim, and includes no held tail-work observer or bound.

### Extractor receiver isolation

The existing authored-window selection law also applies when an extractor
conditionally writes to its dynamic receiver. Those writes issue neither a
registered window move nor a row command. Internal shared bounds and comparison
functions must remain private under the repository's encapsulation rule. This
does not prescribe an extractor receiver identity or require callback purity.

The support-window owner adds conditional writes to `limit`, `offset`,
`compare`, `extract`, and an irrelevant field through raw and one-group ordered
factories. Its reference uses authored support, numeric rank and requested
bounds. It checks rows, size and surviving indices after input, occupied bulk
admission, window moves and hidden-anchor reveals. Each of the ten receiving
states reaches five constructed histories in each campaign. Original models,
histories, seeds and run budgets remain; all 6,221 prior registration identities
are retained, with 27 additions. The irrelevant-field case remains a passing
neighbor on the original source.

On operator `91cb3fcb5db6915af1f233c6d1b36bebd388ed875bf720cb71f75de4166b1c36`,
the expanded owner reports public selected-row violations. For example, a
conditional `this.limit = 0` silently hides the authored rows. Calling the
captured extractor as a free function fixes the leak while preserving its
property-read point, invocation count, argument, returned value, admission
timing and subsequent group lookup. The corrected operator is
`7e4ff4a27756c950a291b3f0ad6690eb714f2bc03b62cab3e02180264e0dfc42`;
the owner is
`6e5e9005a9dde22b49c247d2eb8da949d5e4e89a042053675fbe4ea2097385a0`.
State `a2fcee5f` and the other 30 IVM production sources remain unchanged.

The exact-source private package run passes 6,248 tests, with zero failures or
skips, standard types, strict lint and formatting. Its transform receipt binds
all 32 IVM sources with the filesystem module cache disabled. The sealed
handoff is `/tmp/2501-current-shared-extractor-receiver-validation-1206/HANDOFF.json`,
SHA256 `ee7af15dcff5d362208079c2e359e48c149e8a1275fc4d3374eaa39890eb9553`.
An independent source and evidence review approves the exact two-file patch;
it does not claim another execution.

Integration applies the stronger owner first. From `packages/db-ivm`, the
actual-checkout command is:

```sh
node ../../node_modules/vitest/vitest.mjs run \
  tests/operators/topk-support-window-oracle.test.ts \
  --testNamePattern ivm.topk-default-support --config vite.config.ts \
  --coverage.enabled=false --typecheck.enabled=false --maxWorkers=1 \
  --pool=forks --fsModuleCache=false
```

It reports 20 passing and 46 failing selected units before the
production edit, then 66 passing and zero failing units after it. The first
RED is a selected-row comparison, not setup failure. The old member call is
the original-defect control; the 46 failed units include consequences and are
not all counted as separate mutant kills. Integration receipts are in
`/tmp/2501-root-receiver-adoption-1206/{red,green}/RESULT.json`.

This evidence covers bounded numeric-rank raw/grouped receiving paths. It
establishes neither arbitrary receiver behavior nor active private-flush
interactions. Canonical mutation closure, final runtime measurements and final
compressed sizes remain separate gates. Experimental `e858` operator mutation
results do not establish coverage of this corrected shared operator.

On that corrected shared source, the unchanged official size CLI measures
the typical app at **223 fewer gzip bytes and 33 fewer Brotli bytes** than
merge-base `eac952d18`. All eight app scenarios shrink in both formats. Package
deltas, in gzip/Brotli bytes, are IVM `+378/+336`, DB `-855/-694`, and Supabase
`+1/+3`; their subtotal is `-476/-355`. The DB context is the shared `74af`
identity implementation, not an experimental encoder overlay. This is a
compressed-size result, not evidence that the latency regression is resolved.

The size receipt is
`/tmp/2501-minimal-landing-official-size-1206/all3-size-summary.json`, SHA256
`ac1cf4328cf7d694eddbb2ff6ff8a331fd7dbd4fd81b0fceb6f62c5b08e400b8`.
The first Supabase baseline attempts failed because its private cached checkout
lacked installed dependency links. The retained repair receipt records 17
same-lock links, a successful minified baseline build, and restoration of every
link. Production sources, compiler configuration and the existing DB/IVM
outputs remain unchanged. The final three-package CLI invocation succeeds and
reuses verified minified outputs; its 16 app chunks exactly match the separate
successful core measurement. Test-only SQLite changes require no production
package build in this comparison.

### Nested comparator row-admission refusal (2026-12-06)

- **Law:** API-ROW-REENTRY-1, Kyle Mathews (`KyleAMathews`), 2026-12-02,
  continues to require synchronous same-operator `processElement` refusal
  before row or supplied-result mutation inside an authored comparator.
  Caught refusal preserves outer completion and later ordinary admission.
- **Reach:** the existing support-window owner adds two generated grouped
  receiving profiles: optional typed fifth-argument setup and ordinary
  four-argument setup. Small and bulk constructions retain random ranks,
  counts, targets and windows. Each of eight new public-attempt/completion
  states reaches five histories in each construction in both fixed-seed
  409033 and fresh campaigns. The original 42 states, grammar, model, check,
  construction order and 100-run budget remain. Handle exposure, requested
  peer flush and inner comparisons are measured only. Forced no-handle
  controls pass with every optional measurement zero.
- **RED:** the stronger owner was applied to the actual checkout before
  production changed. Its row-refusal command reports 6 passing
  and 95 failing selected registrations; 4393 are
  unselected. The first relevant registered violation is
  `row admission refused after peer flush at grouped peer flush insert comparator`,
  recorded before the outer comparator returns. The small shrunk history is
  installed 2, incoming 1, target 0, rank 0, offset 0, limit 1.
- **GREEN:** saving the previous `#comparing` value before comparator entry
  and restoring it on normal return makes the actual package pass
  **6300/6300** tests with zero failed or skipped registrations.
  The collect-only preimage and full-run manifests retain all 6272 current
  registration entries, including duplicate-name multiplicities, and add 28.
  The owner retains all 4,466 original entries and passes 4,494. Package types,
  strict source/owner lint, formatting, `pnpm lint:changed` and diff checks
  pass. No private checker/type examples were copied to increase these counts.
- **Mutant:** restoring the prior operator is the original-defect control
  rejected by actual-checkout RED. Private find-reset-to-false and
  sort-reset-to-false controls also fail at that public checkpoint; the sort
  control preserves small-case success and fails bulk cases. Existing legal
  result-callback admission and four-argument/no-handle controls remain green.
- **Limits:** no handle-exposure, deferral, comparator-pair/order/count,
  uncaught-failure recovery or `finally` cleanup promise is added. This is
  bounded numeric raw/two-group evidence, not provider/framework evidence.
  No new canonical gap run, compressed-size or runtime claim accompanies this
  integration; whole-PR readiness remains separate. Performance candidates
  remain private.

The production operator changes from
`7e4ff4a27756c950a291b3f0ad6690eb714f2bc03b62cab3e02180264e0dfc42`
to `28e263eeb6f41c78c2865b5ede1a347906c71d29ae9b2472d7e5e163efb477cc`.
The helper stays
`a2fcee5f7bd6529a79b18609489cc4c6e46dff417c72b6ba594b6345c03a6e9d`;
the strengthened owner is
`08d1e29ef21167a0f410e0ae3e4e471a7120e394df4e848c0c3089fd4ed606f4`.
All other 31 IVM production files, including `index.ts`, and the Git index
remain unchanged from the integration preimage.

Actual-checkout commands, transformed-source bindings, nested violation causes,
reach counts and retention manifests are retained in
`/tmp/2501-pg-r1-actual-integration-run2-1206/`. Its RED command runs the
`ivm.topk-comparator-row-admission` selection; GREEN runs the entire package,
with one fork worker, coverage/typechecking disabled for runtime, and the
filesystem module cache disabled. Types run separately. The exact command
arrays are in the phase `*-COMMAND.json` receipts. Private source-bound
controls and the separate 6,302-entry supplemental evidence union remain in
`/tmp/2501-phaseguard-nested-comparison-plan-1206/oracle-extension/v3/FINAL-HANDOFF.json`.
That union is not the actual package test count.

Independent source/evidence approval is recorded in
`/tmp/2501-phaseguard-nested-comparison-plan-1206/oracle-extension/v3-independent-review.json`,
SHA256 `f2e0cee67c7000c54ee2edbf4ba6065593a4cf6566560948b746ae00107025bc`.
It records the independent review message; it claims no additional execution.
The lossless ledger keeps PG-R1's production gap separate from PG-R1-REV1's
unsupported v2 reach obligation. The latter is repaired by public-only required
reach and the permanent four-argument profile, without changing the adopted law.

### Ordered-work history-local reach migration (v1, 2026-12-06)

- **Law:** the existing compiler-window sorted-slice and joined complete-publication
  laws in `query/live/ARCHITECTURE.md` are unchanged. The same 25 properties,
  models, matrices, labels, checkpoints, campaign budgets and three `afterEach`
  blocks remain. Each matrix history now checks its required cuts inside
  `compareAt`; two global maps, flags and `afterAll` checks are removed.
- **Reach:** all 144 compiler histories supply their three cuts (**432 states**),
  and all 128 joined histories supply held/settled (**256 states**). Every native
  enumerated state reaches exactly once. Reach observations follow the original
  comparison observation, preserving its checkpoint.
- **RED:** private authored drivers omit compiler `moved` or joined `held`.
  Each selected registered history fails at its intended `OracleViolation`
  checkpoint, with 997 tests skipped, including aggregate reach. The same cases
  pass clean; another history cannot supply the missing local premise.
- **GREEN:** the actual checkout passes **996/996 before and 998/998 after** at
  seed 409033. All original names and multiplicities remain; only two native
  reach units are added. Full DB test types and strict owner lint pass. Four
  baseline shadowing warnings are removed by binding-only callback renames.
- **Mutant:** the two omitted-cut controls calibrate this instrument repair.
  No production defect, production change or production RED is claimed.
- **Limits:** unchanged finite matrices and compiler/loader receivers with
  controlled adapters; no provider/framework timing or universal work claim.

Actual-checkout receipts, source guards and final lint/diff checks are under
`/tmp/2501-ordered-work-actual-landing-1206/`; the reviewed patch and local controls
are under `/tmp/2501-ordered-work-owned-reach-repair-1206/`. Production sources,
tool pin and staging are unchanged. The one private original-M292 CLI recheck,
run `1b54088dcbf8`, completes without `Digest already called` and reports killed
with zero gaps. Its raw registered-test rejection is a production `TypeError`
in `createAliasScope -> canonicalizeExpression`, with `(unnamed)` law. This is
not a named-law assertion kill or a framework fix; other historical captures
remain unclassified. No second CLI recheck is credited to this integration.


### Join and HAVING array identity (2026-12-06)

- **Law:** the existing compound-join output-sensitive identity law and
  `ir-identity.operator-code-wide` compile-outcome relation remain unchanged.
  Instance-local inherited-JSON and redirected-species arrays keep native
  iteration and indexed inputs. Equal identities must preserve the original
  selected-row bags or public compile outcomes. The join authority remains the
  existing identity contract and the guide's Compound Join Conditions; the
  HAVING comparison observes production's error class and adds no error-priority
  rule. No global prototype or Ref.path behavior is changed.
- **Reach:** two additive campaigns in the existing owners reuse
  `expectedCompoundJoinRows`/`runCompoundJoinBoundary` and
  `buildWide`/`wideOutcome`/`expectIdentitySharingMatchesOutcome`. The original
  compound cases, complete wide product, budgets and controls remain registered.
  Generated join-coordinate translations cross direct, FROM QueryRef and joined
  QueryRef receivers with plain/inherited/redirected lists. Generated HAVING
  literals cross those list forms with absent/bare/groupKeys grouping. Each of
  the nine states per campaign reaches five constructed bases in both fixed
  seed 409033 and fresh campaigns. Budgets are 25 join and 100 HAVING histories;
  missing-state and collapsed-identity calibrations pass after repair.
- **RED:** unchanged actual-root IR
  `6ebdb6cb02302afde5b6216d1bde7d347ac1cffafd0c9227221e0cf2947818de`
  passes the original **447/447** registrations. The strengthened owners then
  report **499 passing and 36 failing** registrations: **26 named-law
  rejections** (15 compound-join identity and 11 operator-code identity), plus
  **ten blocked clean calibrations**, counted separately. Public pre-edit probes
  independently establish all three join receivers: base pairs `(1,10),(2,11)`
  differ from `(2,10)` while wrapped-list identities collide. Wrapped HAVING
  lists collide for `HavingRequiresGroupByError` versus
  `GroupingOperatorRequiredError`; plain controls retain distinct identities.
- **GREEN:** replacing the two native maps with the existing `projectArray`
  yields **535/535** on the actual root, retaining all original 447 registration
  names and multiplicities. The IR is
  `c99decfb9b76b79abb039d70c6e67c75bc8c6d2c231ff841955b4dda072dc39e`.
  Only canonical join-list and implicit-conjunction input projection changes;
  the source grows by 20 raw bytes. Final DB test types and strict lint of the
  four changed source/test/registry files pass.
- **Original mutants:** a private join-map-only restoration reports
  **514 passing/21 failing**: 15 named identity-law rejections and six blocked
  clean calibrations. A separate HAVING-map-only restoration reports
  **520 passing/15 failing**: 11 named operator-code-law rejections and four
  blocked clean calibrations. Both retain the same 535 registrations and the
  other boundary's repair. Calibration blocks are not mutant kills.
- **Limits:** the pinned shrinker preserves the law but can reduce a failure to
  another receiver or grouping form under it. Receiver-qualified checkpoints
  do not prevent this; the separate pre-edit public probes supply receiving-path
  evidence. These finite initial-publication and compile-outcome witnesses add
  no framework/provider, arbitrary cache-history or global-tampering promise.
  Other authored arrays, Ref.path iterator policy, the historical full-function
  gap report, global `lint:changed`, compressed size, performance and PR readiness
  remain open. No new gap job, build, size comparison or benchmark accompanies
  this evidence. Setup-only attempts and a mislabeled repaired-root repeat are
  retained separately and excluded from RED and mutant counts.

The canonical runtime IR owner is
`5518e907907939a8fa64007cd9d84f85dba7b4af48a2f76cc171f793ae17a1d4`;
the companion identity/output owner is
`dacf137078c404024659feca5abddef19396e7404480d72d6e2420052a650153`.
After those runtime checks, official formatting changes only two indentation
spaces before one IR-owner comparison. The final IR owner is
`0f6f2bd7f51e1d4eab3a103d1be89e4c3acbb08241cd76117b9f0e2acec482d9`;
final types and lint cover it, and no post-format SUT rerun is claimed.

Source bindings, command arrays, public observations, reach counts, registration
retention, nested named-law failures and the whitespace-only delta are under
`/tmp/2501-ir-join-having-public-probes-1206/`. Its sealed `HANDOFF.json` has SHA256
`fe23af5292cd266de3db3e50cecde129037f064950b461eec49819e128ec6490`.
The minimal `production.patch` has SHA256
`9a0857a203228498831e56bc3e9b9ae54d04cebccdac49945ed2956c69815d1f`.
This evidence precedes composition with the separate function-policy refactor.


### Four DB capture owners use registered receiving reach (2026-12-06)

At HEAD `db55f58e73ac473b2f5da54da332b4f4dcbd7733`, the input-metadata, Effect-metadata, published-metadata and source-health owners independently reproduced `ERR_CRYPTO_HASH_FINALIZED` under ordinary inherited configuration and the installed standard gap CLI. The first three stacks point to file `afterAll` assertions (original lines 143, 728 and 2135). Source-health's error belongs to the nested structural suite `afterAll` (`assertHealthReach`, original lines 1775/3597), while its module error list is empty. Its before/after-each gates remain. Raw before errors, causes, commands and source receipts are retained in `/tmp/2501-four-capture-owners-1206/`.

The adopted metadata and source-health laws are unchanged. The repair records actual cuts in each history's trace, declares the existing finite matrices through `oracleProperty`, and rejects a history missing its own owed cut. Source-health's existing required-prefix driver now checks all 26 states within each registered judgment, with a fresh, legal 0–2-restart suffix construction. Its original six-run fixed/random suffix campaigns remain. No production, framework, dependency or pin changed.

| Final owner | SHA-256 | Passing tests |
| --- | --- | ---: |
| `packages/db/tests/query/virtual-row-fields-input-oracle.test.ts` | `26554caf442af228308ebb6558b3db8b5ca5ca01ff033d566ea3eb2c97c4a1c2` | 4,916 |
| `packages/db/tests/query/virtual-row-fields-effect-oracle.test.ts` | `29f340d56fc87ca8504c294c97d3d2af1d63207959475f598a550ffa5992b29c` | 393 |
| `packages/db/tests/query/virtual-row-fields-oracle.test.ts` | `559e97b0a4a9c7acf242363b456976c1f130d7d462d44161b176e7d71184137c` | 1,703 |
| `packages/db/tests/source-health-oracle.test.ts` | `c5f776370c005ceba227c42c390991e5ef32687ba1c6cef84cfc1d2aa0c47f2d` | 551 |

The combined standard capture baseline passed all four owners (7,563 tests); the diagnostic stopped deliberately before mutation work. A later lint/type correction replaced two async-without-await unsubscribe cleanup wrappers with immediate `Promise<void>` executors. They preserve synchronous unsubscribe and turn a throw into rejection. The published-metadata owner then passed a fresh standard capture baseline (1,703 tests) on its final source above. Other final owner hashes still match the combined baseline. Final DB test types, strict four-owner lint with zero warnings, and `pnpm lint:changed` pass. The type input differs from final published-metadata text only by one explanatory comment; the exact hash bridge is retained.

Reach is required and observed: input 20,625 callback + 95 direct-source + 594 inline + 1,188 compiler states, each once; Effect 1,280 callback-profile + 5,512 metadata + 120 membership states, each once; published metadata retains all 313 aggregate states, each reached; source-health's 26 structural states each reach five times in the construction and six times in generated histories, in both campaigns. Fifteen bound calibrations remove an actual cut and are rejected by the corresponding registered check. Existing histories, labels, laws, ownership, model, random arbitrary, run budgets and seeds are retained (25 registrations; AST comparison reports no differences in those fields).

| Requirement | Outcome for this repair |
| --- | --- |
| ORC-001 | Adopted laws, authority and limits retained exactly. |
| ORC-002 | Existing independent semantic judgments retained. |
| ORC-003 | Receiving-cut obligations are explained beside native reach/checks. |
| ORC-004 | Finite histories and random arbitraries retained; constructed restart suffix stays inside the existing twelve-step language. |
| ORC-005 | Existing public drivers and checkpoints retained; paired observed production-source receipts have zero drift. |
| ORC-006 | Fifteen bound missing-cut calibrations pass; no production-mutant result is credited. |
| ORC-007 | Fixed/random campaigns and budgets retained; both structural campaigns enter all required states. |
| ORC-008 | No domain-model state changes; only reach bookkeeping moves into traces. |
| ORC-009 | Existing state names retained. |
| ORC-010 | Original file/suite errors retained separately; synchronous cleanup and Promise rejection behavior preserved. |
| ORC-011 | No shared semantic-model fault is claimed; this is capture-lifetime bookkeeping. |
| ORC-012 | This head, source hashes and receipt packet bind the repair evidence. |
| ORC-013 | Each omission control removes a cut that its clean selected history actually reaches. |
| ORC-014 | No provider/framework receiving claim is added. |
| ORC-015 | Native declared finite reach and the constructed/generated structural checks enforce the retained obligations. |
| ORC-016 | Registrations remain exclusively through `oracleProperty`. |

Limits: this unblocks these four baseline owners. It does not fix the framework's general file-hook capture defect, supply a completed mutation campaign, or close any DB/IVM/Supabase changed-function gap. Full-matrix credit uses the native reach units; a filter that omits those units establishes only the selected histories and their own required cuts. Independent source review `landing_behavior_review` accepted the bounded repair before the final diagnostic-string/lint corrections; those corrections have fresh closing checks. Complete evidence: `/tmp/2501-four-capture-owners-1206/HANDOFF.json`.

### Penultimate retirement and changed-row readmission (v1, 2026-12-07)

The existing [support-window owner](../../../packages/db-ivm/tests/operators/topk-support-window-oracle.test.ts),
property `ivm.topk-hook-pending-support`, retains the adopted signed-support,
selected-size, immediate four-argument native-result and retained-index laws.
Their authority remains the operator contract and this record's
[native/super-call promise](#production-reduction). An outer retirement must
emit the outgoing row incarnation even when its caller-result receiver readmits
the same key with a changed payload and rank. Delta order remains unspecified:
the new receiver chooses the first positive append and permits an earlier
outgoing append. This adds coverage for the existing contract and a private
representation refactor; no production defect or production RED is expected
or claimed.

Eight additive constructions cross two/three-row penultimate retirement,
raw/grouped operators and separate/shared result sinks. Exact retirement frees
support before changed-row readmission; the existing independent command model
and signed comparison judge native return, size, outer return, reopening,
drain and next use. Each state reaches **five constructed histories in each
fixed-seed 409033 and random campaign**: eight states, sixteen measured entries.
All old histories, construction order, laws, model/check and 100-run budgets
remain. All **6,312** prior registration identities and multiplicities remain,
with **32** additive registrations; no new oracle owner is introduced.

The measured source versions are SHA-256:

| Source | Actual root | Private representation refactor |
| --- | --- | --- |
| `src/operators/topKState.ts` | `a2fcee5f7bd6529a79b18609489cc4c6e46dff417c72b6ba594b6345c03a6e9d` | `6410c9160e20c902079b58c7a202e225136d29cddeae9c99c1c304c557512a14` |
| `src/operators/topKWithFractionalIndex.ts` | `28e263eeb6f41c78c2865b5ede1a347906c71d29ae9b2472d7e5e163efb477cc` | `a283b103a997905a7c084eaf689545370dd648b475a2bc8f9e081abd03e63449` |

Both runs use owner SHA-256
`2a335ff597381405fc3bffcd06e97c6de2738fc1e97cef8898acff71d79575a3`
and [companion](../../../packages/db-ivm/tests/operators/topk-run-result-oracle.ts)
SHA-256 `fe4f7623f3b518d6e6d79e45e57ec00c6c873962efe19d2f65b1b18176822b3b`.
The unchanged actual root and exact private refactor each pass **6,344/6,344**
package tests, with identical registration counts and no failed or skipped
tests. Transform receipts bind all 32 executed IVM source modules with one fork
worker and the filesystem module cache disabled. Strict two-file lint, oracle
lint, IVM types and DB test types also pass. Production, staging and installed
framework/pins remain unchanged by this strengthening.

- Swapping only the two emission calls while retaining both captured rows is a
  **valid outgoing-first alternative**. It passes all **1,425** hook-property
  checks and all sixteen new reach entries; it is not a mutant kill.
- The exact sixteen constructed fixed/random law units first pass on the
  correct private helper. Reading a reoccupied slot for the outgoing row then
  fails all sixteen under `unit live weight at caller result outer return`,
  checkpoint `caller result outer return`, with nested `OracleViolation`
  causes. Calibration and determinism registrations are not selected.
- Returning the last index for a penultimate match fails all sixteen under
  `all public checkpoints observed`, checkpoint `hook receiving` (two versus
  eight). Shrinking removes the result receiver. This is an earlier-path
  checkpoint/completion rejection, **not a composite receiving-cut kill**;
  the retained verdict does not identify the underlying exception further.

Portable replay commands from `packages/db-ivm` are below. The recorded runs
add source-alias and transformed-source hash guards around `vite.config.ts`;
apply the stated private source variant before replaying its control.

```sh
TANSTACK_DB_ORACLE_SEED=409033 node ../../node_modules/vitest/vitest.mjs run \
  --config vite.config.ts --coverage.enabled=false --typecheck.enabled=false \
  --maxWorkers=1 --pool=forks --fsModuleCache=false

TANSTACK_DB_ORACLE_SEED=409033 node ../../node_modules/vitest/vitest.mjs run \
  tests/operators/topk-support-window-oracle.test.ts \
  --config vite.config.ts --coverage.enabled=false --typecheck.enabled=false \
  --maxWorkers=1 --pool=forks --fsModuleCache=false \
  --testNamePattern '(?:fixed seed 409033|random seed): caller result (?:raw|grouped) [23]-row penultimate retirement readmits a changed row from incoming callback (?:separate|shared)$'
```

The original all-skipped selector attempt is retained as setup failure and
excluded from kill evidence: Vitest's internal suite separator is ` > `,
while JSON `fullName` uses a space. Corrected runs require the exact sixteen
executed identities. The first JSON reports also omit nested causes; two brief
diagnostic control runs retain raw causes and the framework's existing verdict
observer. Both have zero unhandled runner errors. These bounded scalar-row,
single-reentry witnesses supply no full mutation/gap, provider/framework,
performance, compressed-size or whole-PR closure claim. This documentation-only
append runs no new gate; final changed-file lint remains separate.


### Ready-error receiving coverage after independent review (2026-12-07)

The existing Collection sync publication owner now generates first-ready callbacks that queue sync work and throw an exact value, including `undefined`, before a later subscriber throws. The independent authored-error model, explicit caught flag and required observed ready-error path retain five constructed histories per fixed/random campaign. This is coverage integration only; the structural drain production candidate remains unselected.

The original 249 test identities, laws, histories, budgets and seeds remain. Their shared callback comparison previously overconstrained distinct-key positions. `ChangeListener` and the pre-existing [DEC-01](change-event-batch-order.md) permit those positions to vary, while preserving callback boundaries, per-key traces and multiplicity. The repaired fresh-key comparison honors that allowed set, matches receipt records by key/multiplicity, and treats public key iterators as bags. Five ordinary controls through the same test-free judgment fail the old predicates and pass the repaired predicates. Eight bound negative controls reject omitted/duplicated source and receipt keys, split/merged callbacks, wrong receipt outcomes and incomplete reaction snapshots. No new oracle owner or product ordering law is introduced.

Fresh actual-root validation passes 273 tests in the oracle owner, five ordinary same-check admissibility controls, the existing lifecycle undefined-failure/empty-ready receiver, two manifest checks, and an actual guarded replay of the new ID. DB types and strict affected-file lint pass. The source-bound integration receipt also records the required end-of-turn `pnpm lint:changed` outcome. The 273 owner tests comprise the retained 249 and 24 ready-error tests; controls and the lifecycle receiver are separate. The manifest maps the new ID and the two already-registered TopK small-flush IDs to their actual owners. Production, framework/pins, existing TopK witnesses and staging are preserved; these paragraphs append to the existing evidence.

Receipt snapshots are explicitly fulfillment-reaction observations. They do not prove the earlier same-stack resolution point. Raw empty callbacks are retained, but this property does not judge readiness-notification delivery; the existing `collection-lifecycle.test.ts` witness separately checks later ready effects and an empty dependent callback after throw undefined, without specifying a redundant-empty count for the nonempty truncate.

A separate bounded public-API probe used the existing invalid-comparator index-crash path: A's subscriber queued B and obtained its public Promise; B's row installed, then index application threw before B's event. Status was `crashed`, rows 1/2 were readable and only insert 1 published. B's receipt stayed pending through 32 microtask checkpoints and cleanup plus eight more. This is an observation, not a permanent-pending proof, bug verdict or settlement-closure claim. The open question remains: must an accepted receipt settle after this index-application crash, including after cleanup, and with what outcome, or is pending permitted for the comparator-contract breach? No production or rejection policy was changed.

### Counts prefix across source replacement (v1, 2026-12-07)

The existing [support-window owner](../../../packages/db-ivm/tests/operators/topk-support-window-oracle.test.ts),
property `ivm.topk-support-window`, now observes the raw size getter's outer
return when its first constant-true predicate call changes source support.
The authority is the public `SetSizeCallback` contract: it counts leading
values in a window prefix. Its exact JSDoc from `eac952d18` is restored above
the exported type. With unchanged finite offset/limit, every such count is an
integer in `[0, limit]`; valid source effects cannot make one window contain
more rows. This does not choose entry/exit freshness, predicate visit order or
callback count. No Map-iteration behavior supplies product authority.

Twenty-four additive constructed cells cross widths 1/2/3 with same-key or
different-key retirement/readmission, a retained peer, continuous support,
replacement before counting, and retirement leaving empty. Weights, ranks,
payloads and offsets remain generated. The outer return/error is recorded;
the existing signed relation also judges nested-drain and later rows, size,
surviving indices, full reveal, drain and reuse. The old nonmutating exact-prefix
block is byte-identical. Old histories and 100-run budgets remain; all 4,526
prior owner registrations remain, with 102 additions. The oracle owner is
`fc7f4761ae101e78985b479b032e5a7244b544a95fd014069bf236d972e87df2`
through both accepted RED and GREEN.

- **RED before production edits:** unchanged helper `a2fcee5f` and operator
  `28e263ee` report 359 passing and 28 failing selected raw-owner checks.
  Twenty failures are nested `OracleViolation` product rejections at
  `counts prefix outer return`: eight under `leading prefix within fixed capacity`
  and twelve under `counts prefix call completed`. Width-1 retirement/readmission
  returns 2; wider full retirement, including leaving empty, records
  `TypeError: Cannot read properties of undefined (reading '1')`.
  The other eight failures are blocked clean reach calibrations, not kills.
  Passing constructed units each reach five bases; failing units reach their
  state before the first-base rejection, without a five-base claim.
- **Repair and GREEN:** the raw getter resolves its default group once; grouped
  getters retain their sum and ignore predicates. `TopKState.size` keeps captured
  start/end and checks current row length before each dereference. It neither
  caps a result nor snapshots rows. The same selected owner passes **387/387**;
  the full latest IVM package passes **6,446/6,446**, with no failed or skipped
  tests and all **6,344** prior registration identities/multiplicities retained.
  All 24 states reach five constructed histories in each fixed-seed 409033 and
  fresh campaign: 48 reach entries. No observation or expectation was relaxed.
- **Independent original-behavior mutants:** private snapshots each execute the
  same 48 constructed fixed/random law units, excluding calibrations and
  determinism checks. Restoring only the old group-map getter produces twelve
  intended capacity-law failures and 36 passing neighbors. Restoring only the
  old loop bound produces twelve intended completion-law failures and 36 passing
  neighbors. Every rejection is a named `OracleViolation` at outer return;
  product TypeErrors are observations, not uncaught runtime kills. Both private
  sources are restored afterward; actual-root production stays fixed.

Final production SHA-256 values are:

| Source | SHA-256 |
| --- | --- |
| `packages/db-ivm/src/operators/topKState.ts` | `76513929897c7bf40acd447416778ae1a61c79d3f828f8e93ef6e91c7b906ab3` |
| `packages/db-ivm/src/operators/topKWithFractionalIndex.ts` | `f4b7e0613321cbc5a6f6384a902fbd7cd5773d7bf5434ffcf8c942285684a46d` |

The recorded runs bind transformed source hashes, use one fork worker and
disable the filesystem module cache. Latest DB/IVM fixtures are inventoried
from the actual checkout. Strict source/owner lint, oracle lint and both IVM
and DB test types pass. The bound-violation and product-exception checker
calibrations pass. The first instrument attempts retain static failures and
six stack-sensitive determinism diagnostics separately; accepted RED and GREEN
use stable error name/message observations, with raw original stacks retained
only as diagnostics. Final runs and mutants have zero unhandled runner errors.

Portable raw-owner replay from `packages/db-ivm`:

```sh
node ../../node_modules/vitest/vitest.mjs run \
  tests/operators/topk-support-window-oracle.test.ts \
  --config vite.config.ts --coverage.enabled=false --typecheck.enabled=false \
  --maxWorkers=1 --pool=forks --fsModuleCache=false \
  --testNamePattern '^Signed support and window oracle: array(?: | > )ivm\.topk-support-window(?: | > )'
```

The full-package command omits the file and name selection. The recorded runs
add source aliases and hash guards around that package configuration. Existing
review and coverage records retain this evidence; changed-file lint follows
their append. Other production, staging and framework/pins are preserved.
These are bounded raw-prefix and settled-output results, not a full changed-
function mutation report or provider/framework proof. Shipped-byte cost and
runtime performance are unmeasured; no build, size run or benchmark is credited.
