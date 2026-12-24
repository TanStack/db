# A disposed election reserves a durable term after its writer wait

This is an open enforcement defect under the existing reload budget law (e).
The reload oracle promises that a reload disposed while its terms wait reserves
none. Merged [PR #2219](https://github.com/TanStack/db/pull/2219) explicitly
includes a tab close while its terms wait and records a term reserved during
tab close among its original RED results. No general rule canceling already
admitted durable work is proposed here.

A later failed Electron IPC call motivated the investigation. That artifact
records a `reserveLeadershipTerm` invocation after main handlers were removed;
it proves no durable reservation because the request fails at that boundary.
The separate native diagnostic leaves storage open to judge the durable effect.

The bounded diagnostic uses actual Node Web Locks, a real file-backed SQLite
database, the unchanged BroadcastCollectionCoordinator and the unchanged SQLite
adapter. Both histories finish normal startup, prove a writer request is
pending after the scheduler check, and prove zero reservation calls before
releasing that lock.

| History | Actual durable reservation | Reopened leader term |
| --- | --- | --- |
| Keep election live, release writer lock | One, before disposal | 1 to 2 |
| Unsubscribe and dispose, then release writer lock | One entered after disposal; expected zero | 1 to 2 |

Rows, metadata/token, row version and reset epoch stay unchanged. The disposed
case exits nonzero for the explicit expected-zero/actual-one comparison, with
no setup failure or timeout. The three relevant production hashes match before
and after. The native probe is a fixed diagnostic, not a generated primary
oracle and not real OPFS/Electron receiving evidence.

Source inspection explains the later cut. `acquireLeadership` checks disposal
after its scheduler wait, then waits for the writer lock. The eventual lock
callback calls the captured term reservation without another lifecycle check.
A later check can prevent leadership publication but cannot undo that durable
term. The current reload disposal history holds work before the earlier check.

The repair belongs in the existing shared reload owner and its actual receiving
drivers. Preserve that earlier disposal history. Add a generated writer-wait
neighbor and keep the zero-term model prediction independent of coordinator
flags. Hold the real writer lock, establish pending election and zero calls,
complete Collection cleanup/coordinator disposal, then release and drain that
exact callback while the database and receiving handler remain available.
Compare actual reservation SQL/count and durable term, including reopen.
Retain a live neighbor that reserves once. A reservation already entered before
disposal has no rollback obligation from this law.

The receiving fixture needs coordinator disposal separate from final database
and handler closure. Native, OPFS, Electron IPC and actual Electron main/renderer
paths must each establish their own wait and observation. These generated and
host gates remain open; no production fix or allowance is claimed.


## Shared-owner extension and first generated RED

The new `reload-writer-wait-campaign-oracle.ts` companion keeps the existing
`expectedReload`, `observeReload` and `reloadViolations`. It preserves all old
fixed histories and run budgets. Its twelve-run fixed/random campaigns add
eight lifecycle/count profiles: live or disposed elections, with one through
four eager Collections. Constructed histories carry their required profile.
The complete-startup disposal prediction retains full startup budgets and zero
term reservations, distinct from the older disposal during a held startup read.

All four receiving drivers now separate coordinator disposal from database and
handler closure. The shared loop holds the actual writer lock, completes
preloads, observes every election's pending writer request and zero reservation
SQL, then disposes or keeps the election live. It drains held and pending writer
and leader locks before acknowledged SQL recording and durable reads. Production
awaits the adapter/IPC reservation promise inside the callback, so this drain
follows backend completion. Cancelled requests and callbacks that no-op are both
permitted. Raw readers reopen without starting a new election.

The fill supplies nonempty row metadata and a source token through a real
adapter transaction. A measured pre-release premise requires nonempty row
metadata, the token and expected-key entry. The differential certificate retains
rows, row metadata, collection metadata/token, row version, expected keys,
compatibility flags and reset epoch. A missing diagnostic certificate remains
unknown; it is never recorded as successful preservation.

Independent reviews exposed and repaired two recorder gaps before production:
fallible close/reopen could erase the deciding term cut, and later diagnostics
could mask an already recorded non-term mismatch. The receiver now freezes the
post-drain certificate first. Partial inspection carries unknown facts and a
structured diagnostic. The companion judges measured violations before later
diagnostics; a diagnostic after a clean product cut fails receiving separately.
Four ordinary controls use the primary receiving and comparison path to check
term and content mismatch retention, standalone receiving failure, and an
isolated missing required-profile tag. They assert the exact deciding difference
and retained diagnostic cause. Actual OPFS and Electron controls use that same
registration and comparison.

R1–R3 stopped at static setup and supply no runtime credit. R4 revealed a fill
mistake: the direct transaction omitted explicit row-metadata mutations. Its
observed metadata was empty, so it supplies no qualifying campaign RED. R5
repairs that seed. All four native controls pass with the observed nonempty
evidence premise. The Browser Node fixed-seed campaign has four live passes and
five finite `writer-wait durable term` REDs: four disposed constructions and the
generated unit. Forty-seven normal raw observations, including shrinking and
repeatability work, independently confirm complete startup, K pending writers,
zero pre-release reservations, one later reservation per Collection, durable
and reopened term 1→2, unchanged contents and no secondary failures. The
Electron Node suite failed import and registered no assertions; it gets no
receiving credit. R6 fixes that disposable runner alias and queues complete
native, OPFS and Electron campaigns plus actual receiving controls. Their
completion, calibrated sensitivity and independent audits remain pending.

No production file was changed. This record does not close the production gate
or claim the remaining metadata claim/sync-run lineage work.


## Completed r7 four-path audit and r8 distinguishing controls

Independent r7 review checks 508 complete raw observations across native
Browser, native Electron protocol, actual Chromium/OPFS and actual Electron.
They contain 287 lawful live and 221 disposed-term counterexamples, without a
receiving or cleanup failure. Each property has eight live normal passes,
ten disposed/generated normal REDs, eight calibration passes, four
calibrations blocked by already-RED disposed clean baselines, and eleven
repeatability passes. A blocked baseline is not a mutant kill. All observed
claims, nonempty metadata/token, startup, pending-lock and drain premises hold.
The actual durable term is 1→2, including reopen. Only disposed histories
violate their unchanged-term law.

Two source reviews then repair partial-read loss and partial-fill resource
cleanup. R7 retains each field sequentially before later reads, separates
unobserved fields from observed empty values, and registers filler cleanup at
acquisition. Every Collection cleanup and tab close is attempted, with a guard
set before await. Actual controls preserve a first-Collection term mismatch
when a later read fails, preserve rows when a later same-Collection field fails,
and preserve the seed failure while a second Collection cleanup also rejects.
The remaining resources close and every filler Collection reaches cleaned-up.

The live term expectation is corrected to the accepted contract: one reservation
and a strictly greater durable term, with the same final value after reopen.
README's no-write election contract and the glossary require no contiguous
integer allocation. A greater value that skips integers is allowed. The
original disposed 1→2 RED remains unchanged by this correction.

Native r7 has seven passing recorder controls; OPFS and actual Electron have
six each. R8 adds a normal-success actual tab-close count and a calibration
that regresses BOTH final/reopened terms below baseline. This distinguishes
strict increase from mere inequality without an independent reopen mismatch.
Native r8 has eight passing recorder controls; OPFS and actual Electron again
have six each. The new calibration rejects the wrong value on all four routes.
Only two files differ between r7 and r8, adding controls. Model, production
driver, history grammar and prior comparison are identical. R7's complete
campaigns remain source-bound evidence; files named `*-full-r8` run only the
new calibration and receive no full-campaign credit.

Four direct r6 replays, one per route, each select exactly one minimal history
at seed 22191/path 0:0:0 and reproduce the same durable-term violation, without
a preliminary campaign. Those are r6-specific replay receipts, not r7/r8 replay
executions. Final source manifests match each frozen revision. Explicit `owns`
entries name the base acquireLeadership function in all four properties.

No supported oracle/recorder finding remains in the independently reviewed r8
writer instrumentation. Production repair, same-route GREEN, original-defect
mutant rejection and changed-function gap checks remain open. The broader
metadata claim/sync-run lineage gate is also open, so production is still
unchanged in this continuation.
