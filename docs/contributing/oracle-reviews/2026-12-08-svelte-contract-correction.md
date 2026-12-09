# Svelte performance change: contract correction

This record supersedes the structural contract claims in the earlier
raw-result and multi-model follow-up records. The production change remains
`$state` to `$state.raw` for `useLiveQuery`'s replaced result array.

## Maintained behavior

The maintainer clarified on 2026-12-08 that this PR must not introduce new laws.
Proxy absence, reference identity between `data` and `state`, and structured
cloning were observations promoted into requirements without that authority.
Those requirements have been removed from the oracle and release note. This
performance optimization preserves existing values, list/findOne shape,
key/value associations and updates to reactive consumers. The shared framework
contract has not changed. There is no new timing threshold or representation
promise.

The new `result-consumer-history-oracle.svelte.test.ts` replaces the raw-result
file. Its ten property IDs change from `svelte.raw-result.*` to
`svelte.result-consumer-history.*` one to one. Each retains eight generated runs,
seed 2490, the original lifecycle and single-write histories, and a fixed
regression through the shared model. The removed representation calibrations
judged unapproved requirements; removing them restores implementation freedom.

## Experiments

The semantic oracle passes **210 checks** on the current implementation. The
same oracle also passes 210 checks on original deep `$state`, copied rows and
tracking-only wrappers. These are allowed implementation controls, not defects.
Both old and optimized implementations should pass: this is performance work,
so a semantic RED on the old implementation would enforce an extra requirement.
The separate browser benchmark demonstrates the performance difference.

For the fixed-seed constructed multi-change history, deliberately wrong
implementations fail as follows:

| Implementation | Result | Sensitive observation |
| --- | --- | --- |
| Mutate the raw array in place | 10 failures | Reactive consumer values |
| Return arrays for single results | 5 failures, 5 passing list paths | Public shape |
| Omit keyed deletion | 10 failures | Exact keyed entries |
| Apply only the first source change | 10 failures | Values and keyed entries after a batch |
| Reject a proper builder callback | 2 runtime failures, 8 passing other paths | Valid callback mount |

Runtime rejection is not counted as a registered oracle kill. The first four
mutants fail refinement comparisons. Per-run logs and the immutable scratch
harness were retained under `/tmp/pr2514-oracle-fix` and
`/tmp/pr2514-*-semantic.log` in the implementation workspace.

The driver now varies one to three distinct-key writes in one sync transaction.
Repeated keys begin another transaction. A constructed history derives two
changed rows from the generated payload and keeps the first four arbitrary
tail writes, staying inside the grammar's six-write bound. Fifth and sixth tail
writes remain covered by the ordinary generated campaign, but are not retained
by this batch construction.
Declared multi-change reach requires both multiple writes and multiple delivered
source changes. The source recorder attaches after initial mount, so it cannot
preload the query and hide startup behavior. Lifecycle suffix counts show
constructed obligations, not statistical evidence about tail diversity.

Design grammar: reducing the model's structural requirements triggered a
comparison of allowed designs. The source-row model still recomputes values
from authored writes; it does not mirror the observer or Svelte signal graph.
Deep state, copies and tracking wrappers distinguish implementation freedom from
value/shape/reactivity obligations. The source-row Map and a full array replay
are alternative model representations; either predicts the same selected
values at committed, flushed checkpoints. No universal equivalence is claimed.

## Completed review intake

Astra, Sol and Opus completed independent reviews. Kimi did not execute its
brief and is not counted. The earlier record's statement that Opus was pending
was true at that revision; its completed findings are evaluated here. No review
found a production violation under the accepted immutable-result contract.

| Source item | Disposition and evidence | Preserved value |
| --- | --- | --- |
| Astra A-001 tracking-only wrappers | Stale: the maintainer rejected introducing a proxy-absence law; wrappers pass the current oracle | Observe values inside every consumer |
| A-002 getter mislabeled callback | Already fixed: actual builder callback plus retained getter; rejecting callback fails two paths | Receiving-path distinction |
| A-003 normalized single shape | Already fixed: shape compared before value normalization on all ten paths | Supplied Collection and DbClient coverage |
| A-004 stale keyed entries | Already fixed: exact keyed entries by value; missing deletion fails ten paths | Preserve key/value associations, not identity |
| A-005 missing historical RED | Historical chronology retained; a semantic RED is not expected for this optimization | Do not manufacture a law to reject old code |
| Sol S-001 chronology | Duplicate A-005 | Same historical limitation |
| S-002 green/reach | Experiment retained: 120 checks at reviewed revision; not evidence against Astra's mutants | Separate GREEN from sensitivity |
| Opus F1 keyed membership | Already fixed by A-004; its original mutants passed 120 checks but shared ordinary conformance rejected them | Oracle ownership differs from total test coverage |
| F2 only single-write transactions | Fixed now: batchSize dimension, distinct changed rows and actual delivered-change reach; first-change-only fails all ten paths | Multi-change transactions |
| F3 identity/cloning authority | Fixed now by removing unapproved representation requirements per maintainer direction | Distinguish optimization from API promises |
| F4 missing gap check | Reports obtained; final status is recorded below | Tool coverage and stable-key comparison |
| F5 predetermined lifecycle reach | Valid evidence limitation; actual source-batch premise is now separately measured and constructed | Do not call suffix reach arbitrary diversity |
| F6 direct row edits change source | Documented in changeset and Svelte overview; existing immutable-row contract requires Collection updates | Keep form drafts separate; no proxy recovery machinery |
| S1 infinite-query rawness | No new representation law; infinite hook is unchanged and no new coverage is claimed | Scope receiving evidence accurately |
| S2 caller proxies | Corrects prior wording: original conformance supplied no caller proxies, so no executed caller-proxy restriction was demonstrated | Distinguish theoretical restrictions from tested inputs |
| S3 cycle guard | Stale: recursive raw/clone checker removed; current bounded acyclic fixture claims no graph or cloneability law | State fixture bounds |
| P1 production first | Duplicate A-005; original chronology remains unchanged | No retroactive pre-edit claim |
| P2 receiving paths after repair | Historical timing acknowledged separately; current comparisons test preservation | Receiving evidence cannot rewrite chronology |
| P3 connector review usage limit | Confirmed: connector did not complete a review; zero-actionable finding count applies to CodeRabbit only | Count completed reviews accurately |
| E1 80 failures versus 48 | Both revision-bound: 80/40 at the reviewed 120-check revision; 48/40 at earlier 88-check revision | Keep counts attached to their revision |
| E2 no full-suite count | Refuted as stated: earlier record contains 17 files/1093 tests with helper-extraction chronology caveat | Current suite must still be rerun |

This accounts for all five Astra items, two Sol items and fourteen Opus items
(including scope notes, process notes and evidence notes). Items are kept
separate even where their remedies overlap. The raw Opus report and append-only
working ledger were retained in the implementation workspace. The loss audit
checked its six findings, three scope notes, three process notes and two
evidence clarifications against this record.

Astra's executed false-green experiments had the strongest discrimination.
Opus usefully challenged authority and batching, with two evidence claims that
needed revision context. Both are recommended for future reviews. Sol supplied
useful independent GREEN/reach evidence but missed the adversarial gaps; use it
with a stronger mutation brief. None of these finite campaigns establishes
correctness for every lifecycle or framework.

## Evidence limits

This owner observes bounded acyclic nested records/string arrays, ten Svelte
receiving paths and committed `flushSync` checkpoints. Other framework drivers,
SSR/hydration, optimistic settlement and earlier publication cuts keep their
existing owners. The optimization's benchmark is workload-specific and has no
DOM rendering. Identity and cloning are not maintained contract claims.

## Paired gap evidence

The final non-provisional report (`aeb5c81bed19`, final-report directory) passes
all seven baseline oracle files and has no nondeterministic tests. Across 161
mutations it records 91 registered kills, 49 survivors, 12 unreached and nine
production crashes. The main comparison (`95299541cf04`) had 86 kills and 75
gaps. All 160 shared stable keys preserve prior kills; the one new initializer
key is killed. All 70 remaining gap keys were already gaps in the baseline.

The [anchored inventory](2026-12-08-svelte-gap-report.md) retains every remaining
key and its baseline outcome. These are not claimed closed or dismissed as
pre-existing. The repository's changed-function allowance gate remains open
until the maintainer decides whether these anchored gaps block this one-line
performance change. No new API law is proposed to reject allowed designs.

## Subsequent maintainer decision and final local validation

Kyle Mathews approved addressing the anchored gaps separately and requested
[#2541](https://github.com/TanStack/db/issues/2541) as the next-session handoff.
This resolves the pending allowance gate for #2514 without closing the gaps or
introducing new laws. The issue retains the exact report and reproduction.

The normal final Svelte package run passed 17 files and 1,183 tests, with no type
errors. The replay suite passed 125 tests. These complement the gap runner's
15-file baseline; they are distinct runner totals, not additional mutation kills.

CodeRabbit's follow-up correctly identified the batch constructor's four-write
tail prefix and code-span quoting in the gap report. Documentation is corrected;
production, grammar, model, observations, assertions and run budgets are unchanged.
