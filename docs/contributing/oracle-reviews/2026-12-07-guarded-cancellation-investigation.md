# Guarded cancellation and backend authority

The recommendation is to retain D21's core-handoff acceptance boundary. Successful
local cache storage does not require accepting a cancelled delivery into the
originating Collection. The bounded experiments below demonstrate that the local
receipt can reject while SQLite, a peer, and a fresh Collection retain the
source's result. No guarded acceptance exception is adopted by this report.

This is an investigation, not an oracle repair or a production fix. The
production alternative ran only in an isolated execution checkout and was
restored afterward. The evidence does not close the follower composition cluster.

## Authority and the distinction that matters

The maintainer clarified on December 7, 2026 that the backend is generally the
source of truth, with purely local data as a separate case. A source sync
transaction here delivers backend data to local replicas; it is not the backend
mutation itself. Cancelling that delivery cannot reverse the backend mutation.

[D21](2026-10-22-sync-metadata-session.md) explicitly places persisted source
acceptance at handoff to core. Before that handoff, an aborted signal abandons
the transaction and its receipt rejects. The public `SyncConfig.commit` contract
then makes cancellation ineffective after acceptance; its applied receipt waits
for visibility. The existing abort-graph law preserves independent successors
and rejects dependent successors, stopping the run in the latter case.

Backend authority alone does not select a cancellation boundary. It removes the
earlier argument that a saved SQLite copy necessarily forces local acceptance.
The historical statement that an abandoned transaction "wrote nothing" must be
read against its original buffered-before-storage history. Extending that
inference to erase an independently established durable write would lose a real
fact. The local source history and the durable replica need separate projections.

## The distinguishing execution

The fixture starts with row 1 at `count: 1` and metadata from backend position P.
The authored source input delivers Q. The storage request uses the actual guard,
actual SQLite writer, and actual elected coordinator. After successful storage,
the fixture withholds only delivery of the coordinator result to the originating
wrapper. The peer receives its real notification and applies Q. The caller then
aborts before the originating wrapper reaches core.

The isolated alternative changes only the signal passed at that final handoff:

```diff
 applyTransactionToCollection(
   openTransaction,
-  durablyAccepted ? undefined : signal,
+  signal,
 )
```

This is a discriminating experiment, not a proposed complete patch. For the row
update without a successor, both elected roles produce this trace:

| Checkpoint | Current originating Collection | Signal-honoring originating Collection | SQLite and the peer |
| --- | --- | --- | --- |
| Successful durable result held | Count 1; receipt pending | Count 1; receipt pending | Count 2 |
| Cancellation and source receipt settlement | Count 2; receipt fulfills | Count 1; receipt rejects with `AbortError` | Count 2 |
| Actual later row-and-token restore | Count 2; receipt remains fulfilled | Count 2; original receipt remains rejected | Count 2 |
| SQLite file reopened into a fresh Collection | Count 2 | Count 2 | Saved count 2 |

After rejection in the alternative, the originating source's cursor is absent;
the cache and peer retain Q. The explicit later restore installs both Q's rows
and Q's cursor. That later input does not retroactively fulfill the abandoned
delivery's receipt. Explicit metadata and source replacement show the same
separation for their respective objects.

## Execution scope and results

The final diagnostic enumerates 32 histories per implementation, 64 executions
total. It uses `node:sqlite`, a real file, two real Collections, elected
`BrowserCollectionCoordinator` instances in Node, BroadcastChannel, and Web
Locks. Source-progress admission is enabled through the real adapter option, as
the Browser persistence factory enables it for its built-in coordinator. The
backend result is authored adapter input; no remote backend or SDK ran here.

| Histories per implementation | Count | Current receipt result | Signal-honoring result |
| --- | --- | --- | --- |
| Signal already aborted at `commit` | 6 | Reject | Reject |
| Guarded request held before the actual writer; then abort | 6 | Fulfill | Reject |
| Guarded durable result held; then abort, without successor | 6 | Fulfill | Reject |
| Guarded durable result held; independent successor queued; then abort | 2 | Both fulfill | Predecessor rejects; independent successor fulfills |
| Guarded durable result held; dependent successor queued; then abort | 2 | Both fulfill | Both reject; originating Collection crashes |
| Core acceptance established with visibility held; then abort | 6 | Fulfill after visibility | Fulfill after visibility |
| Ordinary transaction already applied before its durable reply; then abort | 4 | Both fulfill | Both fulfill |

The three source effects are a partial row update, explicit row metadata, and a
truncate followed by a replacement row. Both leader roles run every effect and
timing control. Successor controls use the partial row update. An unrelated
optimistic fixture row holds visibility in the post-acceptance controls; the
data judgments project source keys 1 and 2.

Both final diagnostic runs complete all 32 histories without setup, timeout, or
cleanup errors. These passes establish functioning recorders and their premises;
they are not passing oracle campaigns. Applying D21's unchanged receipt rule to
the recorded histories yields 16 receipt differences in current production and
zero in the alternative. Separate evidence analysis checks every fresh
Collection's source-key rows and metadata against its reopened file, and all 16
alternative guarded abandonments against the pre-delivery local state.

The existing `sqlite-persistence.abort-graph` oracle separately passes all five
selected tests on each implementation. Those are neighboring controls through
its existing recording adapter, not additional native receiving coverage.

The before-writer control exposes an important detail: current guarded code
suppresses the signal after starting the storage request, even when cancellation
precedes the actual SQLite write. Its behavior therefore does not implement the
narrow proposed rule "only cancellation after durable success is ineffective."

The file reopen uses a fresh SQLite connection, adapter, and Collection. It does
not merely inspect the still-open connection. Same-run restoration is explicitly
requested through `readSourceProgress('cursor', true)` and compared afterward.
The two alternative dependent-suffix histories correctly have no same-run
continuation after their crash; their fresh-file Collection still restores Q.

Earlier diagnostic attempts remain distinct from this result. The first
recorder incorrectly attempted continuation after dependent-suffix fail-stop.
A plain `hydrateBaseline()` invocation was then found to be a no-op for eager
Collections, not a receiving read. A later explicit-restore attempt omitted the
adapter's optional admission capability and failed with `TypeError`; that was a
fixture failure, not a production RED. The final run supplies that capability
and observes the actual row-and-token restore. None of those earlier failures
earns an oracle kill or a production-fix claim.

## Why existing coverage misses this case

The primary owners are the sync metadata session model and its persistence
receivers, together with the persistence abort-graph owner:

- `packages/db/tests/sync-metadata-session-oracle.ts` models source acceptance,
  cancellation, source reads, and its existing durable projection.
- `packages/db-sqlite-persistence-core/tests/sync-metadata-guarded-order-oracle.ts`
  already holds the real guarded result after writer settlement, but never
  aborts the commit signal at that boundary.
- `packages/db-sqlite-persistence-core/tests/persisted-oracle.test.ts` exercises
  independent and dependent aborts while the cancelled transaction has not made
  its own durable change. Its existing result cannot establish the new crossing.

The missing composition is durable replication of Q followed by abandonment of
Q's local delivery. A model that cancels both facts together is wrong for this
history. A comparison only after a later restore also misses the receipt and
local-source distinction at abandonment.

The production branch to investigate is the signal suppression in
`applyBufferedSyncTransactionUnsafe` and its `applyToCollection` callback.
Restoring the signal is sufficient for these bounded cancellation observations;
it is not sufficient evidence for all adjacent resume, version-accounting,
reconciliation, or lifecycle paths.

## Shipped path and next repair

The only shipped source adapter found using `expectSourceProgress` is Electric.
Its guarded stream batches use `commitSourceTransaction()`, which calls
`commit()` without an AbortSignal. Its cancellable subset snapshots call
`commit(opts.signal)` on another path without staging the source-progress guard.
The guard itself is an internal, unstable adapter capability. These direct
adapter histories demonstrate its composition with the public sync commit
contract; they do not reproduce an Electric SDK defect or establish that its
normal guarded stream delivery takes this cancellation path. Cleanup and source
replacement are separate lifecycle questions.

The recommended next step is oracle enforcement under D21, rather than a new
acceptance law. Extend the existing source model with the independently authored
durable event, without accepting the cancelled local source frame. Feed actual
peer delivery and actual restore as their own inputs. Generate the before-write,
after-write/before-handoff, and after-acceptance schedules, including metadata,
replacement, independent successors, and dependent successors. Compare source
reads and the receipt at abandonment, then cache and peer facts, then valid
continuation or a fresh restore. Calibrate rejection of false fulfillment,
erased durable data, false receipt success during later restoration, and an
incorrectly accepted dependent successor.

Those histories still need registration through `oracleProperty`, declared
generated reach, required receiving-host evidence, independent oracle review,
and the normal RED/GREEN/mutant and changed-function gap work before production
repair. These diagnostic examples discharge none of those closure obligations.

## Source identity and remaining limits

The execution snapshot is commit
`6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf` plus its existing working changes.
The source archive SHA-256 is
`7488c7a6e9c6d1f19589518e2c7a329e14fcd853de7f09065895239368a81699`.
All 469 recorded production-file hashes agree before and after execution. The
alternative changes only `packages/db-sqlite-persistence-core/src/persisted.ts`
with the single substitution above. The accompanying source manifest identifies
the exact tested modules, recorder, configuration, and downloaded results.

No production or existing oracle source is changed by this investigation. No
generated reach, real Chromium/OPFS, Electron, actual provider, unknown storage
outcome, cleanup, cache rotation, overlapping restore, or arbitrary future
continuation guarantee is established. The previously proposed acceptance
exception remains unadopted; this report supplies evidence for keeping D21 and
repairing its composition and enforcement instead.
