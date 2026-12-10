# Metadata authority across cache claims and sync runs

The remaining primary session-oracle gap composes metadata semantics with
retired/expired cache claims and cleanup/restart. Existing claim and follower
oracles cover parts of those boundaries. No allowance or new lifecycle law is
introduced by this investigation.

A bounded independent native experiment uses actual Collections, on-demand
sync, file-backed SQLite, BrowserCollectionCoordinator and real Node Web Locks.
It records setup S0, receiver R0, peer P0 and rotator W0/W1 separately. R0's
actual storage target supplies receiver observations. Setup or peer authority
never substitutes for its claim. Four profiles, twenty-one checkpoints and
twenty-three finite checks complete without an unhandled rejection. Five
monitored source/driver hashes remain unchanged.

- A valid R0 keeps using retired G0 after W1 creates head G1. Rows, nested row
  metadata, collection metadata and the complete opaque source token reach G0;
  G1 stays exact. Run-only missing-row metadata stays distinct from durability.
- Expired setup S0 does not invalidate live R0. S0's exact read rejects while
  R0's retired-generation source operations still work.
- Expired R0 cannot borrow live P0. A new demand recovers privately to G2,
  preserving P0/G0 and head G1. The obsolete provider callback is inert.
- Expiry after source publication but before durable admission rejects with
  PersistedCollectionDurabilityError and crashes the Collection. Its attempted
  transaction is absent from storage. Peer/head facts stay exact. The accepted
  contract demands neither rollback nor automatic recovery at this cut.

These are native diagnostic observations, not generated primary coverage,
production REDs, mutant kills or actual OPFS/Electron evidence. An earlier
unreached adapter hold is a setup failure. Superseded probes used an invalid
absent-row update and called callback indices runs; final r4 uses legal inserts
and the glossary's distinct concepts.

## Callback replacement is not Collection cleanup/restart

One observation initially suggested that a new run retained old collection
metadata after private recovery. The actual core sync-run generation settles
the distinction. Provider callback index changes 0→1 while the core generation
stays 0. The new callback reads retained collection metadata. A separate atomic
source-progress read of G2 returns no token and incompatible evidence, so that
in-memory value does not certify a durable continuation.

The glossary distinguishes a sync run from provider callbacks and a persisted
cache generation. Core truncate keeps collection metadata
(packages/db/src/collection/sync.ts around line 654), and SessionModel.truncate
preserves collection events. startScopedRecovery rotates storage, performs an
internal truncate and optionally sets one resetMetadata key. Its custom-source
restart retires the underlying callback and reenters the source within the same
outer wrapper invocation. No authority requires clearing all collection keys.
The rival clearing rule would contradict that same-run contract.

Actual Collection.cleanup moves the core generation 0→1. A later start claims
G1, restores its rows and metadata, and loses the prior run-only metadata.
D9/D18 distinguish keeping metadata from writing it; D16 supplies the
missing-row metadata lifetime. None equates a callback replacement with cleanup.

## Required primary extension

Keep SessionModel as the metadata authority. Add an independent relation for
claim roles, storage identity and core sync-run identity. Retain the existing
recovery grammar's eighteen schedules and budgets. Construct valid-retired,
expired-receiver/live-peer, expired-setup/live-receiver, late old-storage result,
and cleanup-at-response/read/application histories. Compare the current run,
peer and head before a later successful write can conceal an intermediate error.

The existing receiving driver fixes its diagnostic target from the setup claim
and freezes its first source callback/metadata handles. Extend it with actual
role/target observations and separate current callback views. Do not silently
change old evidence to read a replacement claim or call a provider callback a
new core sync run. Preserve every acquired claim and release separately.
Actual OPFS and Electron need their own receiving evidence, including the
clock used by their SQLite host. Generated reach and semantic mutants remain
required before this gap is closed.

Private complete artifacts are retained under
/private/tmp/native-metadata-lineage-results/native-metadata-lineage-probe-r4/.
No workspace production file was edited by the experiment.


## Held-write reference correction before registration or production

An independent authority review rejects the candidate's terminal-only ending.
The distinguishing legal trace is deferred old work that has not reached core
when expiry invalidates its claim. D21 and the established cache-claim tests
allow rejection of that old receipt with SyncTransactionAbortedError and private
recovery. A terminal-only model would fail that legal implementation. Conversely,
the published-write expiry rule requires a named local durability error and
crash when storage fails after public application. Old public base alone does
not prove handoff never occurred; a genuine storage rejection may still be a
terminal durability failure before publication under the README failure rule.

The revised reference will permit complete accounts for both rejection paths.
The held source reads its own intent; its public base can still be the whole
predecessor or successor. Terminal refusal and pre-handoff abandonment/private
recovery remain distinct settled branches. Neither branch permits success by
transplanting the old transaction into a new generation, borrowing the peer's
claim, or using the head's colliding position as authority. Fresh callback work
must have a fresh admitting claim and transaction. The comparison must retain
one consistent account for the observed history, including the receipt, rather
than pick permissions separately for each field.

This is a reference-model enforcement correction under existing authority,
not a new product law. The candidate is not yet registered or credited with
runtime evidence. Primary generated receiving and mutants remain open.

The next independent review distinguishes the two accounts' held cuts. A public
stage-zero row proves application and therefore excludes later pre-handoff
abandonment. Only the terminal account may allow that public successor. The
abandoned account must retain the predecessor public base while reading its
committed metadata intent. D21 and the cache design's published-write expiry
rule establish this restriction; old public base alone still permits either
account. A splice control must reject a published held base followed by an
otherwise coherent abandoned/private-recovery suffix. This correction precedes
runtime credit and production changes.

## Generated companion authoring and instrument review

The cache-lineage candidate now registers forty constructed profiles. Five
lifecycle topologies cross actual elected role, full/partial updates and named
metadata set/clear. Values, opaque tokens, successor counts and metadata-free
updates remain random. The same-storage topology restores fresh hydration
authority after actual Collection cleanup/restart. A separate twenty-four-profile
cleanup companion adds held response/read/application, same-storage restart,
fresh source work, original old notice/callback delivery and missing-row
recreation. These registrations are authoring work, not completed receiving
or cluster-closure evidence.

Independent reviews found and corrected instrument gaps: exact expired reads
must reject, per-callback observations must reach comparison, rejected original
transaction IDs must stay absent across storage namespaces, and successful
source requests/applications must retain their actual callback's admitting
claim. Scheduled applies run through supplied scope adapters, so the recorder
observes those boundaries and preserves the regular scheduler barrier. Each cut
freezes its request/application prefix and settlement states; later work cannot
be attributed to an earlier cut. Public value comparisons precede diagnostic
reads and later failures. A wholly new transaction after terminal refusal has
its own refusal/admission observation. The abandoned branch requires callback
retirement, private recovery and usable freshly admitted work.

The native six-case cleanup diagnostic also found a recorder lifetime defect.
A response returning after discard could enter the next recorder generation.
The repaired recorder captures its delivery generation before the pull await
and validates it at the original delivery point. Metadata delivery stays after
the held response. Thirteen ordinary controls pass; removing the guard gives
two assertion failures. Six native diagnostic cases complete with current data
and metadata unchanged after old delivery. These remain diagnostic evidence;
generated/OPFS/Electron cleanup receiving is still required.

A private full-checker calibration, bound to frozen r7, accepts terminal
store-first, terminal published and lawful abandoned/private-recovery accounts.
Changing only the abandoned account's held public base to its published value
is rejected at settlement. The model-derived synthetic builder is retained as
comparison controls, with no production or receiving credit.

The first native candidate also exposed fixture teardown ordering. In three
same-storage local-role profiles, every authored comparison passed in roughly
half a second; removing the peer provider first then caused roughly thirty-one
seconds of cleanup and two RPC timeout warnings. Collection-first teardown
passes four corresponding cases without a warning in roughly four tenths of a
second. An additional actual pending-RPC observation finds empty maps after
Collection cleanup and remains quiet for another 31.5 seconds. This is a
fixture shutdown repair, not a production RED. Earlier r5/r8 campaigns were
stopped as superseded; partial raw receiving comparisons do not establish a
complete campaign. A later r9 attempt stopped before checks because its runner
named a nonexistent source checkout. R10 restores the frozen writer-r8 base
and includes the current instrument repairs. Results and final reviews remain
pending at this entry.

The runtime/source inventories differ deliberately: the teardown probe tracks
the 325 runtime files present in its frozen r5 copy; the continuation's separate
workspace inventory still checks all 469 original production files. Neither
inventory supplies additional receiving coverage. No production code was
changed for this authoring work.

## Completed r13 receiving and remaining instrument findings

The r13 receiving runs subsequently completed on the unchanged production
baseline. Native SQLite passed 399 selected units, actual Chromium/OPFS passed
381, and actual Electron passed 381. No selected unit failed or was skipped.
Per host, the cache family ran 82 normal, 131 calibration and 43 repeatability
units. The cleanup family ran 50 normal, 48 calibration and 27 repeatability
units. Native additionally ran eighteen ordinary controls. Each of the forty cache and twenty-four cleanup profiles reported five
entries in each fixed/random constructed unit; generated units retained eight
histories. Each profile has one required builder. The installed framework
checks all five generated base histories for that builder, while the shared
checker separately qualifies every generated output. These counts do not claim
five distinct builders per profile.

Independent audits bound these runs to the complete 4,729-file snapshot,
overridden by the thirty-six formatted input hashes. All nineteen differences
from the original snapshot belong to that declared overlay. They verified all
469 production baselines and the private native runner configuration chain.
Raw receiving records per host comprise 633 cache and 358 cleanup records;
these include repeated executions and do not count independent histories.

Bounded native production mutants also ran in isolated copies. Reapplying an
old detail after restart gave four comparison violations at `old original
delivered`, under `cleanup and restart preserve the current run metadata`.
Original and restored code each passed all four. Removing exact-claim read
expiry gave two comparison violations at `claim expired`, under `expired exact
claim cannot borrow peer authority`; original and restored code passed both.
All eighteen records completed without body or cleanup diagnostics. These are
native comparison kills, with no additional host-mutant or cluster claim.

All actual expired-write observations chose terminal refusal. The permitted
abandonment/private-recovery account remains a synthetic whole-checker
positive control, not actual receiving evidence. A published-prefix/abandoned-
suffix splice is rejected. No D21 change or guarded acceptance exception was
introduced.

Final independent review identified three instrument gaps despite those clean
bounded observations: active-cut status was recorded without comparison;
expiry relied on an initially returned claim rather than its latest durable
deadline after legal renewal; and callback cleanup qualification could borrow a
later flag. Those findings preserve r13's observed results but prevent credit
for those missing sensitivities. The r14 successor snapshots callback facts
per cut, judges active availability, and chooses exact expiry from actual
current durable authority, with and without a real deadline extension. Both
deadline equality and one tick later are generated. The original forty
profiles remain reconstructible within the expanded ninety-six profiles.

The first r14 attempt passed type checking and stopped at a grammar-control
lint error before receiving tests. That attempt supplies no runtime evidence.
The corrected r14b snapshot is under verification. Its outcome, new sensitivity
controls and independent delta review must be recorded before this authoring
gate closes. Production files remain unchanged throughout this continuation.

A separate replay review found four missing host configuration mappings. The
repaired manifest generated six seed-and-path commands, all executed once
successfully on the r13 receiving code. A required-profile calibration repair
also demonstrated that private guardless checker copies fail the intended
shared-checker difference check, rather than borrowing an outer missing-state
failure. These are bounded replay/checker results, not new product REDs.

## Completed r14b receiving and r15 review repairs

All three r14b receiving runs completed: native 807/807, actual OPFS 776/776,
and actual Electron 776/776. Each host ran 194 cache campaign, 310 cache
calibration and 99 cache repeatability units, plus 50 cleanup campaign,
96 cleanup calibration and 27 cleanup repeatability units. Native also ran
thirty-one ordinary controls. No selected unit failed, remained pending or was
skipped. Full changed-file lint passed. The earlier r14 lint-stop attempt is
separate and supplies no runtime credit.

The framework matches the repository's b3dbde0 dependency pin. Its default
constructed-base count is five: each named builder receives five separately
drawn bases, with a fresh history checked against its declared entries each
time. These owners supply one builder per profile, and separately qualify
every generated output. Both native campaigns reached all ninety-six cache
and twenty-four cleanup profiles this way. The frozen effective source tree
contains 4,730 entries; exact input, runner and original production bindings
were independently verified. This does not claim five builders per profile.

Additional independent review identified three remaining instrument defects:

- Cleanup token equality rejected a valid allocation policy: old run 0,
  invalidated token 1, restarted run 2. The accepted contract requires distinct
  current-run authority and completed cleanup, not allocation at only one
  internal instruction. R15 permits monotonic allocation and keeps exact
  callback/claim binding. A coherent relabeling positive control retains all
  public observations, with invalid old-run/callback controls alongside it.
- An obsolete callback's intermediate status was checked only for `crashed`.
  A temporary `loading`, `error` or `cleaned-up` observation could escape before
  a correct final ready cut. R15 checks readiness at every captured active
  callback observation and adds three status-only controls.
- Initial elected-role coverage did not establish changed-generation follower
  writes. The private and fresh-head suffixes ordinarily became local. A
  coordinator using its first registered storage target could therefore pass.
  R15 retains all ninety-six profiles and appends fifty-six follower variants
  across valid retirement, setup expiry and receiver-demand expiry.

The new peer route retains the old P0 generation binding while registering the
actual private or head generation. It records actual elected roles, admitting
callback/claim and matching leader-adapter application. Both coordinators live
in the controlled receiving host. The fixture mirrors only the exact provider
owner and storage ID production actually registered; it creates no replacement
provider result and cannot fill a missing registration. This supplies the peer
provider setup for the write-routing judgment. It does not prove arbitrary
cross-window backend acquisition.

Private-prefix and fresh-head source receipts now have explicit applied
expectations. The production recorder captures a rejection at that same cut
before stopping, so a wrong target's incorrect refusal is a public-error
comparison rather than only a missing later cut. These repairs change no
accepted product law or D21 decision. The first r15 candidate passed type
checking and stopped at two recorder lint errors before tests. The corrected
r15b snapshot is under verification; no new production edit has occurred.

## R15b and R16 receiving results (appended 2026-12-08)

R15b native completed all 1,154 selected units: cache 306 normal, 486
calibration and 155 repeatability units; cleanup 50, 96 and 27; and 34 ordinary
support units. Both R15b receiving hosts, actual OPFS and actual Electron,
reached every construction but stopped at the 3,600-second outer runner limit
without a final report. Those two runs are incomplete and earn no credit.

R16 adds exactly two literal `owns` entries, the inherited
`../db-sqlite-persistence-core/src/broadcast-coordinator.ts`, to the two
Electron lineage files. It changes no law, model, history, driver, comparison
or run budget. The first R16 host runs were lost when their Arclet stopped and
its home directory was erased. On December 8 the checkout was rebuilt, and all
38 runner inputs matched the R16 binding before and after the run. The runner
was unchanged except for a 21,600-second outer limit.

| | Actual OPFS | Actual Electron |
| --- | --- | --- |
| Selected units passed | 1,120 of 1,120 | 1,120 of 1,120 |
| Cache normal / calibration / repeatability | 306 / 486 / 155 | 306 / 486 / 155 |
| Cleanup normal / calibration / repeatability | 50 / 96 / 27 | 50 / 96 / 27 |
| Normal raw records, all passing and complete | 2,332 cache, 406 cleanup | 2,332 cache, 406 cleanup |
| Cache calibrations: violation, omitted-reach raw pass, truncated | 334, 152, 2 | 334, 152, 2 |
| Cleanup calibration violations | 96 | 96 |
| Normal binding issues, diagnostics, malformed records | 0, 0, 0 | 0, 0, 0 |

Qualified reach holds in both the fixed and random campaigns on both hosts:
all 152 cache constructions (96 retained, 56 forwarded) and all 24 cleanup
constructions at five histories each, plus eight generated histories. The 152
omitted-reach corruptions pass the raw semantic check and fail registrar
reach, as designed. The two truncated corruptions are calibrations, not
incomplete normal work.

Limits are unchanged. There is no new native R16 run; native R15b stands
separately. Actual expired writes chose terminal refusal, so permitted
abandonment or private recovery remains only a synthetic positive control.
This bounded lineage evidence closes no other production RED and no cluster.
The R16 selected-replay integrity script was not rerun, because it needs the
erased R15b checkout; a direct effective-source and runner-input check
replaced it.
