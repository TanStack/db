# Metadata receiving: interval evidence and observation cuts

This continuation retains the existing session laws. It repairs receiving
instruments before production work. The backend remains authoritative; a
completed cache write does not create an exception to D21. The complete
metadata receiving gate and the follower composition cluster remain open.

## Named detail: qualify the information actually received

D6/D11 preserve a transaction's ordered named effects. D13/D15 distinguish
unknown storage observations from complete named knowledge. D16 distinguishes
run-local orphan metadata from durable metadata. The primary model remains
`packages/db/tests/sync-metadata-session-oracle.ts`; the named-detail companion
uses that model without production ordering helpers.

The interval validator previously checked each supplied immutable delta, but
could accept an incomplete widened interval. It now requires every certified
fact known to lie in `(from, latest]`. It permits repeated identical deltas and
does not invent facts at unknown integer positions. Positive controls retain
complete widened intervals with repeated facts and repeated responses.
Negative controls omit X, N, or every known fact except R while keeping the
raw, canonical and receipt copies mutually consistent.

Independent review then found a separate hole: canonical intervals and their
derived receipts were not bound to actual raw successful responses. Each
consumption now freezes its raw receiving prefix synchronously. A qualifying
journal must match a successful non-full-reload response in that prefix,
including target, receiver claim, interval and the entire ordered delta list.
A later read cannot supply an earlier receipt's missing response. The added
calibration withdraws raw responses and later receiving reads while preserving
canonical facts and receipts.

Two post-reconciliation diagnostic reads also preceded the public observation
they were supposed to support. These now use the synchronous receiving prefix.
The public cut is captured before the independent durable diagnostic read.
Actual receiving read certificates still qualify the reconciliation; every
completed public cut retains its mandatory durable comparison.

The separate residual cut-attribution repair sets `namedLaterReadCut` before
capturing the synchronous prefix length and starting reconciliation. No public
promise about query count or diagnostic I/O is introduced.

### Executed evidence on frozen named r4

The three-source manifest identifies the two named-detail modules and the
static parameter-type broadening in `boundMetadataRead`. The latter helper's
runtime judgment is unchanged. Both independent source reviewers accepted r4.
Typecheck and focused lint pass. All 469 production hashes and all frozen
source hashes match after execution.

The native primary command is:

```sh
pnpm exec vitest run --config named-primary.config.ts \
  packages/db-sqlite-persistence-core/tests/sync-metadata-named-detail-oracle.test.ts
```

`named-primary.config.ts` extends the recorded source-alias configuration and
selects that file. The artifact manifest retains its exact hash.

The complete native run registers 1,259 units:

| Kind | Pass | Fail |
| --- | ---: | ---: |
| Normal fixed/random campaigns | 24 | 74 |
| Checker calibrations | 252 | 858 |
| Complete-trace repeatability | 51 | 0 |

There are no skips. Each of the 858 calibration failures reports a failing
clean baseline; none establishes a calibrated rejection. Both campaigns reach
all 48 declared profiles. All 1,777 raw executions complete without body or
cleanup diagnostics. Every first public mismatch is row metadata at
`original named detail applied in its original transaction order`.
The raw total includes calibration baselines, shrinking and repeats.

Private receiving-premise controls distinguish the instrument repairs:

| Instrument question | Earlier checker | Repaired checker |
| --- | ---: | ---: |
| Omitted certified interval facts | 12 fail | 12 pass |
| Missing raw response with canonical journal retained | 12 fail | 12 pass |
| Applied cut survives a later diagnostic read failure | 12 fail | 12 pass |

Each set covers partial/full/on-demand paths and both elected roles. The
interval and raw-response controls use two seeded payload draws. The capture
controls cross initial exact-X and later-R cuts. Earlier failures are the
intended assertion failures: incomplete evidence was accepted, or the public
cut was missing. Repaired capture controls retain the shared row-metadata
mismatch and the separate injected diagnostic failure.

These private controls demonstrate checker or recorder sensitivity. They are
not production-mutant kills or successful clean primary calibration baselines.
Full named-detail OPFS/Electron execution remains separate work until its final
results are reviewed. Exact native replay is recorded below.

## Actual wrong watermark followed by a real repair read

The existing coherent-read owner already observes source metadata when actual
receiving row I/O starts. A disposable native experiment now challenges that
observation with production code, rather than a fabricated value sequence.
The workspace production code remains unchanged.

The first mutation advances the public row-version watermark from the held
response position J instead of the actual coherent read R. The second adds a
real hydration read immediately after applying a metadata-only named notice.
Together they expose original M, then read SQLite and restore N before the
ordinary settled cut. The original law requires correct public observations
throughout this interval, not only a correct final snapshot.

| Variant | Selected units | Independent raw result |
| --- | ---: | --- |
| Unchanged production | 24 pass | 120 complete, premise-valid executions |
| Wrong watermark | 24 fail | 63 metadata mismatches at original-delivery cut |
| Added repair read alone | 24 pass | 120 clean executions; old M is discarded before that branch |
| Wrong watermark plus repair read | 24 fail | 63 transient M observations at actual row-read entry 0 |

The selector runs fixed/random constructed units across changed/clear metadata,
three paths and both elected roles. Passing selected units each run five
bases. It does not select the entire generated property or all calibrations.
All actual intervals satisfy `from=2 < J=4 < M=5 < N=6 = R`.

In every compound execution, the additional atomic scope occurs after original
M delivery and before the later probe. Its entry observes M; its returned
snapshot contains N at R. Both the final original cut and the probe cut contain
N. The oracle rejects `a coherent newer metadata effect survives older original
delivery` at `receiving row-read entry 0`. The wrong-watermark-only variation
instead fails the earlier original-delivery metadata comparison. All reads
retain their actual payload, scope, target and receiver claim.

Independent review reconstructed all four production hashes from the baseline
and archived mutation hunks. The runner restores its disposable source in
`finally` and records byte equality. The added-read-only GREEN does not prove
that added branch executed: the correct R watermark discards old M first.
This is a compound watermark/read experiment, not a separate implementation of
per-key metadata stamps.

The identical four-variant experiment also completes on actual Chromium/OPFS.
Each variation selects the same 24 fixed/random units. Baseline and added-read-
only each pass with 120 clean raw executions. Wrong watermark alone rejects 24
units with 62 raw original-cut mismatches. The compound variation rejects all
24 with 64 raw transient-entry mismatches while every original/probe final cut
contains N. Actual read payloads, scopes, targets, receiver claims and interval
premises match. Independent review confirms exact mutation identity and source
restoration. Electron mutant evidence remains separate.

### Exact native replay

Four captured seed-and-path replays each run one history without an earlier
campaign. Row cancellation preserves the publication law before restore;
metadata cancellation preserves `metadata.row.get` at source settlement;
on-demand orphan metadata preserves the baseline peer loss; named detail
preserves `metadata.row.get` at original delivery.

The metadata counterexample shrank from its labelled after-durable unit to a
before-writer history. Its direct replay preserves the defect but supplies no
after-durable timing credit. The orphan counterexample fails before
cancellation, so supplies no later cancellation-outcome credit. The original
full campaign retains the distinct authored timing profiles.

## Remaining receiving work

An actual native probe establishes a feasible late-journal route across twelve
path/role/set-or-clear cases. A threshold of two allows a three-mutation initial
gap to force a full reload. M commits while its earlier response is held;
actual R reads M. Original M then delivers and its public cut is frozen.
Only afterward do missed N and unrelated E commit. The runtime receives the
actual retained `[N,E]` journal from R. This is route qualification, not yet an
extended primary grammar, declared reach, or closure of that oracle gap.

The existing pre-R N cannot appear in a subsequent runtime pull from R. A
new late-journal history must preserve the earlier original cut, certify the
actual receiver target/claim and complete immutable N/E interval, and retain
that proof through projection. Existing early-journal histories remain useful.

The coherent late-journal companion is now an authoring candidate. It uses
the same SessionModel and actual receiving recorder, with a separate property
to preserve the prior coherent grammar's replay stream. An initial three-write
gap forces J to reload at threshold two. R reads M, original M finishes, and
only then do missed N and exposing E commit. Five public cuts distinguish M
from N. Actual immutable requests, receiver target/claim, raw complete journal
responses and hydration completions qualify the final N comparison. A later
row read is optional. Static checks, host execution and independent source and
evidence reviews remain pending; the earlier route-only probe is not product
closure evidence for this candidate.

Schema-aware native, OPFS and Electron factory lifecycles remain open. Their
receiving paths must keep a warmed V1 descriptor, resolve and reset V2 through
the actual factory, judge stale direct and routed operations before another
write, and prove fresh V2 continuation. Full observations include row metadata,
collection metadata/token, certified position, reset epoch and committed IDs.
The actual-factory diagnostic now confirms an originating-adapter violation.
The initial six cases pass both factories' direct stale reads and writes, but
Node's retained source commit fulfills and changes V2 durable data. A refined
twelve-case run distinguishes a direct current write from a current source
write and records the old Collection's status immediately before its attempt.
Nine cases pass and three fail at the required rejection: both Node source
routes and the Browser route whose old source is still ready.

In the failing cases the old source retains schema version 1. Current storage
has schema 2 and reset epoch 1. Its late transaction replaces V2 rows, row and
collection metadata, and token, and advances committed-ID/position evidence.
The registry remains at schema 2. The payload's stage-3 label is distinguishable
data, not a schema-version change. Current public V2 data remains unchanged;
this observation does not establish a separate peer-synchronization defect.

Independent review traces the cause to a shared coordinator mapping: the
ordinary originating source supplies no scoped adapter, and a later factory
resolution replaces the adapter selected for that logical ID. The stale direct
adapter guards therefore work while the routed operation uses V2 instead.
The existing coordinator contract requires the originating Collection's
adapter, so this is an enforcement defect under existing law.

The Browser current-source profile has already crashed the old V1 runtime
before its late call. That case proves current-state protection for its full
sequence but not admission from a live stale source. The direct-current-write
neighbor retains a ready V1 runtime and exposes the Browser route as well.

`sync-metadata-schema-factory-oracle.ts` and its generated campaign/receiving
recorder are now an oracle-authoring candidate for this gap. SessionModel
supplies authored row/metadata values; a separate non-mutation relation checks
the complete current snapshot, registry, committed IDs and public observations
before any fresh continuation. Same-schema and effect-free neighbors preserve
existing freedom. Static checks, generated execution, receiving expansion and
independent review are required before this candidate supplies closure credit.

No product law is extended or retired by this continuation. Known production
REDs, blocked calibration baselines, lifecycle qualification, production repair
and changed-function gap closure remain obligations of the primary owners.

## Schema receipt judgment: authority correction before production

The r7 candidate required every same-schema source receipt, including fresh
continuation, to fulfill. That prediction is stronger than the accepted
contract. For a distinct complete transaction proposed at an occupied position,
the old candidate rejects both a truthful durable application and an observable
terminal refusal unless the former also matches its success-only expectation.
For a direct-write/active-coordinator crossing it likewise demands automatic
allocator refresh, which the public contract does not promise.

The replacement prediction permits complete truthful durability, or a named
terminal durability refusal for those independently certified contradictions.
RFC1659 invariant 7 (the persisted oracle opening contract), the README
Coordinator contract and failure contract, the guide's Errors and limits, and
AGENTS.md's invariant rule supply this authority. The independent authority
review confirmed it before this expectation edit. D21 is unchanged.

Refusal must reject with `PersistedCollectionDurabilityError`, crash the
originating Collection and admit no suffix or automatic retry. It preserves
the prior durable rows, row/collection metadata, token, schema/reset epoch,
position and committed facts. Publication before a durability failure is
allowed, so the comparison does not demand originating public-row rollback.
Known-free, coordinator-only requests retain success requirements. A different
ID for the same complete source position remains idempotent, rather than a
distinct conflicting transaction. A manufactured occupied allocation followed
by refusal can satisfy this safety law; allocator availability is not proved.

An additional authority review distinguishes local receipt identity from wire
representation. The README commit-failure contract and established persisted
receipt tests require the local rejection to be an instance of the exported
`PersistedCollectionDurabilityError`. Wire responses may carry structural error
details. A generic Error or plain object with the same name passed the former
schema check; the repaired receiving recorder captures local `instanceof`
before serialization, and the comparison requires that fact for a permitted
source refusal. A checker calibration withdraws only that class identity.
This enforces the existing public error contract without transporting prototypes.

The revised receiving recorder must retain a fresh refused receipt and its
settled durable cut before probing its stopped run. A diagnostic exception
cannot stand in for this public error observation. Static checks, completed
campaigns and fresh independent reviews of the revised sources remain pending.


## Completed coherent late-journal receiving and recorder correction

Frozen r3 completes the full shared primary campaign on native SQLite, actual
Chromium/OPFS and actual Electron: 185 selected passes per host, comprising 26
normal campaign units, 144 calibrations and 15 repeatability units. Independent
audit checks all 1,362 complete raw records. Every receiving path establishes
`2 < J=5 < R=M=6 < N=7 < E=8`, actual scope/claim binding, M's original delivery
before N, N's missed notice, and the actual complete `[N,E]` journal/receipt.
All five public cuts and final durable values match. No later unknown effect
supplies N. All twelve profiles reach at least five times per campaign.
Native/OPFS use atomic read certificates; Electron supplies legacy read
certificates. An isolated native production mutant drops N's public metadata
while completing the actual receipt. Set and clear both fail the intended final
metadata comparison; unchanged and restored baselines pass. All 469 original
and restored production hashes match.

R4 recorder review then finds two error-path gaps: duplicate early failure
reporting and a closure flag that proves attempted cleanup rather than release.
It also catches a losing Promise-race contender marking an unobserved error as
reported. R4 stops at lint and supplies no runtime credit. R5 uses tagged race
winners, a mutable failure record that preserves `undefined` rejection, and the
real database-release signal. All three ordinary recorder controls pass.
Native r5 again passes the complete 185-unit campaign. Its independently
audited 454 raw histories preserve the exact receiving and value facts above.
Actual OPFS r5 passes its 26 selected normal campaign units and 136 complete
histories, with every profile reached at least five times per campaign.
That selected OPFS run adds no standalone calibration or repeatability credit;
r3's full results remain separately bound to r3. Electron r5 remains pending
until its complete result is independently audited.

## Completed schema-factory RED campaigns and final receiving controls

Native r15 completes 470 tests: 322 pass and 148 fail. These distinguish 24
normal product REDs, 124 calibrations blocked by failing clean baselines, 252
actual calibration kills and 34 repeatability passes. Three class-only controls
reject the wrong local error identity; one is blocked by a product baseline.
All 21 executed-source hashes match. Independent AST comparison qualifies the
local/remote formatting-only differences.

Actual OPFS and Electron r15 each complete 235 tests: 145 pass and 90 fail.
Each supplies 14 product campaign REDs, 76 baseline-blocked calibrations, 112
intended-law calibration kills and 17 repeatability passes. Both campaigns
reach all fourteen profiles. All raw product failures are fulfilled false
successes, with no normal diagnostic or cleanup failure. Permitted-refusal
controls pass, but production has not demonstrated a correct collision refusal.

Electron runs the real renderer, main process, IPC and `node:sqlite` through
the test-only compatibility surface. These results make no claim about loading
the native `better-sqlite3` binding inside Electron. The histories use one
coordinator; multi-tab/window elected failover is outside this campaign.

R16 extracts one Electron receiving conversion for the primary registrar and
all four actual IPC controls. R17 adds explicit retention checks for both the
earlier recorder diagnostic and later renderer/main failure. All four r17
controls pass; types and lint pass; independent review verifies all 22 frozen
source hashes. Only the control file differs between r16 and r17. The full r16
Electron campaign is recorded separately pending its final independent audit.

These are enforcement repairs under existing durability and D21 contracts.
Production repair, valid retired-versus-expired claim lineage, writer-lock
disposal primary coverage and whole-cluster closure remain open.


### Final r5 and r16/r17 audit qualification

Electron r5's selected normal campaign is complete: 26 passes and 136 audited
complete raw records. The combined r5 audit checks 726 histories across native
full, OPFS normal and Electron normal, with zero audit errors. All frozen r5
source hashes match. Full r3 receiving/calibration/repeatability and the native
production-mutant evidence remain separately recorded above.

Electron r16's full campaign independently matches r15: 235 tests, 145 passes,
90 failures, comprising fourteen product REDs, 76 blocked baselines, 112
calibration kills and seventeen repeatability passes. Both campaigns reach
all fourteen profiles; normal records have no secondary diagnostic or cleanup
error. All 22 r16 and r17 manifest entries match. R17 changes only two control
assertions, so r16's full campaign applies to the unchanged r17 campaign path;
no separate full r17 execution is claimed.
