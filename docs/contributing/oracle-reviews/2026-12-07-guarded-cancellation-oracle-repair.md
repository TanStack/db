# Guarded cancellation: oracle repair before production

This work retains D21. A completed SQLite write is distinct from acceptance
into the originating Collection. Cancellation before core handoff abandons
that local delivery. Actual durable storage and peer delivery survive it.
Later restoration is another receiving input; it cannot fulfill the abandoned
delivery's receipt.

This is an enforcement repair under the existing laws, not a guarded acceptance
exception. The [preceding investigation](2026-12-07-guarded-cancellation-investigation.md)
records the authority question and its distinguishing diagnostic executions.
Production has not changed during this oracle-authoring continuation.
Whole-cluster closure and the metadata production repair remain open.

## Independent account and legal histories

The primary session owner remains
`packages/db/tests/sync-metadata-session-oracle.ts`. Its small additions retain
a before-handoff delivery separately from core-held accepted work, expose a
cloned durable projection, and admit an actual collection-metadata restore.
An abandoned before-handoff truncate does not become an accepted truncate.
Existing accepted truncate behavior stays immediate.

`sync-metadata-guarded-cancellation-oracle.ts` composes three independent
projections of authored input: originating source history, completed durable
events, and actual named peer deliveries. It does not infer their expected
values from production classifiers or snapshots. D17 folds the issue-time
effective source row into storage. D22 preserves seed losses judged at arrival.
D16 keeps missing-row metadata local to a run rather than making it durable.
D13 governs an actual later restore, independently of a fresh run's restore.

The grammar has 166 semantic profiles. Partial, full and on-demand paths cross
both elected roles. The timing controls are an already-aborted signal,
cancellation before the actual coordinator invocation, cancellation after the
actual durable result but before core handoff, and cancellation after core
acceptance. Effects cover row data, present-row metadata, missing-row metadata
and source replacement. Successors distinguish disjoint independent work,
partial-row dependency, a pending metadata read followed by a disjoint write,
and a whole-row same-key write with no pending read. Seeds vary their arrival
before or during the deferred delivery and whether they carry metadata.

The full-row independence control follows the recorded dependency law in
[the prior change-event review](pr-1902-change-event-history.md#follow-up-review-queued-partial-update-dependency).
The same-key full-row dependent neighbor explicitly reads the pending cursor.
Removing update mode or that read loses this distinction. Removing signal
timing confuses abandonment with accepted work. Removing seed timing loses
D17/D22; removing missing-row metadata loses the run/durable distinction.

Every profile has a fresh randomized constructed builder in both normal
campaigns. Payloads range from -100 through 100 and repeat counts from one
through three. The base run budget is eight; the fixed campaign seed is
2220051. Reconstruction uses the same grammar as shrinking and replay.
The arbitrary rejects non-profile combinations and out-of-range payloads.

## Receiving paths and public judgments

Native SQLite uses a real file, two Collections, real Browser coordinators,
BroadcastChannel and Web Locks. Chromium uses real OPFS workers and Browser
coordinators. Each history closes its original storage connections before
fresh Collections reopen the same storage. These are authored source inputs;
no provider or SDK behavior is inferred.

The shared recorder holds the original coordinator invocation or result. It
records the actual successful reply and binds its certified position to the
held durable snapshot. The coordinator may allocate a position different from
the request's tentative position. Actual peer notification and drain precede
the peer cut. Per-cut signal observations establish the named cancellation
timing; an original successful acceptance establishes the accepted control.

The comparison judges source metadata, base rows, receipt state and status;
peer rows, metadata and cursor; durable rows, metadata and cursor; the actual
row-and-token read's return value; and both fresh Collections' rows, metadata
and cursor. Rejection identity is compared before serialization. No later
restore or diagnostic failure can replace an earlier deciding error.

Publications and source cuts share an observation order. Permitted publication
prefixes follow actual source input, result-release and optimistic-settlement
events. A final correct value cannot excuse early publication or a temporary
rollback to an older snapshot. The recorder keeps source reads even if the
following diagnostic storage read fails.

An intermediate ordinary-receipt RED was a model error, not a demonstrated
production defect. The persistence README's coordinator contract explicitly
allows published rows while the wrapper receipt waits for durability; a later
durability failure rejects it. Ordinary intermediate observations now admit
each coherent prefix that the contract permits, with success qualified by
already received durability evidence and final applied settlement required.
A sixth model calibration preserves this independent obligation.

## Review and execution status

Two independent reviewers completed source review of the frozen r5 snapshot
at head `6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf` plus the preserved working
changes. Both verified all sixteen manifest hashes and reported no further
supported finding within this oracle's stated scope. Their source verdicts
do not establish runtime reach or production correctness.

The initial native and actual Chromium/OPFS row histories each reproduce the
D21 violation against unchanged production: Q remains in the originating
source and its receipt fulfills after cancellation before handoff. Their
pre-aborted controls pass. Initial revisions also exposed the overstrong
ordinary-receipt checkpoint described above; those REDs receive no product
defect credit. Earlier-version outcomes do not establish final r5 execution.

Later execution exposed another overstrong prediction: invoking an ordinary
successor did not await its acceptance. Its immediate visibility was not owed.
Subsequent reviews required one nondecreasing explanation for the complete
source/storage/peer/receipt prefix, rather than independently allowed fields or
cuts. The source/peer observation precedes its separate diagnostic storage
read. Progress during that await is legal; it constrains the next public cut.
A positive checker control enacts that alternate timing with the same immutable
endpoints. It supplies no actual host-scheduling credit.

An applied successor receipt must have a certificate in the prefix captured
before the diagnostic read. That certificate retains the actual storage target,
managed claim, immutable payload and consistent position. A later successful
read cannot retroactively supply it. The originating peer metadata prefix also
retains its actual named payload and envelope target; matching only a transaction
ID would not establish D11 knowledge.

Both independent reviewers completed frozen r13 source review without another
supported finding. The sixteen reviewed source hashes identify this verdict;
earlier r5/r7/r8 reviews do not establish r13 execution. r13 native preflight
passes twenty selected checks and executes twenty-one accepted diagnostic-
interval controls. Actual Chromium/OPFS preflight also passes twenty checks and
twenty-one such controls. The full native campaign has completed; the final
OPFS campaign is running. Earlier r12 preflights pass twenty native and twenty real OPFS checks,
separately. Existing session neighbors pass 137 checks and abort-graph neighbors
pass five, on their recorded r5 snapshot. At the r13 checkpoint all 469
production hashes still match both locally and in the execution checkout.

The full native r13 run registers 697 units: 140 normal passes, 194 normal
REDs, 97 passing calibrations, 97 calibrations blocked by their clean baseline,
and 169 passing complete-trace repeatability units. No tests are skipped.
Both fixed and fresh-seed campaigns contain a completed matching history for
each of the 166 profiles. This count excludes neighboring histories reached
during shrinking, and does not imply failed units complete their full budget.

Independent audit classifies the 194 normal REDs as 137 invalid source
publications, 41 source-settled row-metadata mismatches and 16 on-demand orphan
baseline peer-metadata losses. The last family preserves a named metadata
payload on the actual peer target but exposes absence after draining; D11/D16
already require that run-local metadata. It is not a cancellation exception.
All 97 failing calibrations report failing clean baselines and supply no
calibration-kill credit. All 169 complete projected repeat pairs agree.

The 3,874 raw executions contain 2,100 passes, 1,174 publication mismatches,
446 settlement-metadata mismatches and 154 orphan baseline mismatches. Raw
totals include shrinking, calibration baselines and repeatability. They are
not distinct bug counts. They contain no parse, body or cleanup failures.
All 519 positive diagnostic-interval controls are accepted. Post-run manifests
confirm the sixteen frozen inputs and all 469 production files are unchanged.

Final OPFS classification, exact direct replay and final receiving evidence
review remain in progress. No GREEN production result, production mutant kill
or full metadata receiving gate is claimed. The
[named-detail continuation](2026-12-07-metadata-receiving-continuation.md)
records additional interval/capture repairs and the separate native real-read
watermark experiment; it does not change this r13 source identity.

The source/result manifest will record final commands, counts, hashes and
review evidence after those runs finish. A blocked calibration baseline is
distinct from a calibrated rejection. A setup failure, runtime error or timeout
receives no comparison-kill credit.

### Final r13 receiving audit and reach qualification

The independent final OPFS audit reports 140 normal passes and 194 normal REDs,
97 passing checker calibrations and 97 baseline-blocked calibrations, and 169
passing complete-history repeat pairs. No selected unit was skipped. The first
normal failures are 138 publication, 40 source-settlement metadata and 16
orphan-prefix peer losses. All 526 positive diagnostic controls are accepted;
3,868 raw executions have no parse, body or cleanup failures. The sixteen
frozen inputs and all 469 production hashes remain unchanged.

This audit corrected a reach claim: both native and OPFS r13 have completed,
matching-profile histories for all 166 authored schedules in each campaign,
but only 154 satisfy the registrar's exact cut-count predicate. Twelve guarded
dependent/read-dependent histories per campaign wrongly remain ready in
production and therefore trigger the recorder's additional restore. All their
required deciding cuts are present in order. They remain semantic REDs; the
extra observation must not erase the achieved input schedule.

The next instrument revision accepts the exact required deciding prefix and
at most that one trailing restore for a model-stopping history. It leaves the
semantic comparison unchanged. Ordinary controls remove every required cut,
swap cuts, duplicate cuts and add unknown suffixes. A separate builder-constant
profile obligation repairs generated-construction enforcement. Neither repair
inherits r13 execution credit; fresh registrar execution is pending.

## Remaining scope

This grammar covers two source keys, one optionally guarded delivery and at
most one successor. It does not establish lost storage outcomes, cleanup or
leadership interruption, schema changes, cache rotation, arbitrary future
continuations or SDK behavior. Electron does not expose the guarded source
capability used here. Other metadata ordering, named-detail, journal and
lifecycle gates remain with the session owner and its existing receiving
oracles. This record grants no allowance for them.


## Completed r14 reach repair and independent host audit

R14 keeps the shared semantic comparison unchanged. The corrected reach check
requires every deciding cut in order and permits only the explained final
restore for model-stopping histories. Builder-constant `requiredState` is
checked on generated constructions as well as named campaign units.

Native SQLite and actual Chromium/OPFS each complete 863 selected units, with
zero selected skips: 140 normal passes, 194 genuine production REDs, 97 prior
calibration passes, 97 prior baseline blocks, 70 new construction-control
passes, 96 new baseline blocks and 169 complete-trace repeatability passes.
All 697 prior registered statuses and first law/checkpoint pairs are unchanged.
Both campaigns now qualify all 166 declared states on each host.

Per host, 332 actual named traces reject 1,668 missing-cut, 1,668 duplicate-cut,
1,336 swapped-cut and 332 unknown-suffix controls. All 24 explained-restore
positive controls pass. Seventy actual transformed-profile controls fail only
their required profile: changing that model-only tag makes every one pass the
remaining shared checker. These controls demonstrate the generated obligation
without disguising a neighboring semantic failure as reach sensitivity.

The final OPFS audit checks 4,061 raw records: 2,187 passes, 1,247 publication
mismatches, 462 settlement-metadata mismatches and 165 orphan-prefix losses.
No parse, body or cleanup error occurs; all 165 orphan bindings qualify and
542 positive diagnostic controls pass. All 169 complete projected repeat
pairs agree. Post-run verification at 21:32:50 UTC confirms all sixteen frozen
inputs and all 469 production files unchanged. Independent reviews report no
remaining supported finding in this guarded repair. Production REDs remain open.

Final private artifacts are under
`/private/tmp/guarded-cancellation-authoring-1207/r14-review/`.
OPFS audit SHA-256:
`6512a407c42c6ded3d1614ee92cebcb8cf188c01cb1006735f36d3a339dc07e6`.
Integrity report SHA-256:
`66c5a9338ff4963f1aa4fd36e6791e10fc465c7a6f9583154812f0de9d41c6a9`.
