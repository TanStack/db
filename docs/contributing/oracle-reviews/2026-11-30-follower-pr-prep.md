# Follower cache rotation PR preparation

Current status, December 1: PR readiness remains open on
`6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf` plus working changes. The complete
recorded preproduction receiving and independent-review gate passed before
the first production edits. Initial SQLite and obsolete-recovery repairs are
under verification. Metadata ordering and informed-D15 receiving distinctions
are being encoded and independently reviewed before metadata production
changes. The [current metadata evidence](2026-12-02-metadata-ordering-instruments.md)
separates completed frozen runs from the remaining receiving gate. Earlier sections record earlier checkpoints;
[post-publication review](#post-publication-review-enforcement-work-reopened)
supersedes their completion statements. Production GREEN, mutation accounting,
final integration and PR preparation remain open. No whole-cluster closure
follows from the initial passing selections.

The current integration target is `d3aec600e2ab62cc622a9dbeb0c4b3251e3a2a7f`. The production patch applied cleanly on that commit. Six merge conflicts in tests, registrations and coverage documentation were resolved while preserving the upstream histories. The new Electric comparisons run against that port before any further production edits.

The earlier integrated metadata implementation was `persisted.ts` SHA-256
`28dc7a211065001dada88845ec92e0d7a8ffbafc543153935e5947ef78fcec8e`.
The OPFS worker is SHA-256
`47ff9f1c1b459af4fa090b68bd1db126d867b024a3632dce57cf063242b35fe5`.
The final integrated type, lint and receiving runs use the same files.

## Independently passing raw publication layer

The local branch `codex/follower-raw-publication-prep` starts on `d3aec600`. Commit `40b4c1de5` adds the oracles and `feabba67a` repairs publication and adds the changeset. On the oracle commit, the bare raw fold failed 12 cases while replay was held. The exact production slice passed 1,071 DB tests, 24 persisted Collection tests, and 73 QueryClient tests. The test slice includes ordered replay. An anchored mutation sample is running on Arca. The full same-seed before-and-after comparison remains open.

Peer metadata is a separate candidate. The combined persistence run passed its native receiver. It needs a standalone gate before a split. Follower rotation follows raw publication for SIB002. The Electric admission and receiving work stays together while the faults below remain open.

The broader mutation baseline exposed 23 ordinary assertions for the retired
raw replay rule. They expected a raw subscriber to retain earlier rows while
replay was pending or after a replay rejection. The corrected assertions
check applied raw commits and preserve adapter acquisition and release,
compiled-query retention, and error identity. The seven affected test files
pass 227 tests on both the standalone raw code and the combined checkout.

## Production review findings

| Finding | Executed evidence | Disposition |
| --- | --- | --- |
| A durable covered insert precedes its held peer notice | Native Node and real PostgreSQL, Electric and Chromium reject the valid partial successor with an unseen-row error. | Confirmed open. |
| A durable covered update precedes its held peer notice | The same hosts reproduce a public row with the old omitted field even though SQLite has the correct value. | Confirmed open. |
| A peer delete applies after the older SQLite position read | The native Node oracle sees the peer deletion in the public Collection before the older read returns. Electric then rejects the legal older partial callback. | Confirmed open. |
| A covered callback supplies a relation schema | The native Node oracle observes `public` through a later mutation where the covered callback carried `tenant_1`. | Confirmed open. |
| Two live SSE completions arrive in one read | The real Electric SDK acknowledges both callbacks. The Collection and SQLite keep only the first row and certify the second endpoint. | Confirmed open. |
| Eager Browser startup uses the optional `AbortSignal.any` method | The real SDK fixture with the method unavailable reports a startup `TypeError`. | Confirmed open. The browser compatibility history needs genuine property absence and cancellation coverage. |
| HTTP and SSE positions use different authorities | SDK source and an actual SSE chunk probe establish the ambiguity. The production loss witness uses SSE. | Add the JSON startup and SSE-to-HTTP fallback controls before choosing a repair. |
| Admission mode can replace the shared mutable guard | The proposed state reduction has source support. The queued-writer comparison must still reject a removed guard. | Proposed simplification. Evaluate with the Electric repair. |
| Existing follower recovery state can replace the extra rotation flag | Source review identified the existing `rotatedStorageId` field and two time-sensitive role checks. | Proposed simplification. Preserve the held-index and superseding-generation controls. |
| An exact SQLite endpoint can return before reading the journal | The existing empty-missing-keys return follows the journal read. | Proposed simplification. Preserve exact, missing-key, local-delete and pruned-journal controls. |

## SDK scope

The SDK itself is outside this PR. The same fixed-seed witness ran against unchanged TanStack DB at `d3aec600` and against the integration candidate with the same installed Electric SDK. The driver waited for the recorded sync application receipts before sampling public and durable rows. Unchanged DB passed all three selected tests. The candidate failed all three. With the ordinary abort API, it acknowledged both writes and committed only the first row while recording the second endpoint. The host without `AbortSignal.any` failed during candidate startup. The earlier acknowledgement-only sample could read unchanged DB before a commit applied.

The bounded PR path is to keep existing SSE publication and apply the new admission rule where a delivery's position is established. The confirmed candidate regressions need DB-side controls for coalesced SSE, HTTP delivery and fallback, plus the host abort capability. An intermediate SSE commit or cold reopen before the second write remains outside the settled comparison. [Electric source publication law](issue-2209-investigation.md)

A second receiving probe used two Chromium OPFS tabs with real Electric and
PostgreSQL. The lagging tab attempted SSE, fell back to HTTP after an empty
SSE response, and held a partial update. Its peer advanced the same handle
past that response. Releasing the older HTTP response rewound the shared row
from the later value to the earlier value. The HTTP-only control passed.
The installed SDK's subscription callback supplies no request identity or
transport flag, and it queues SSE callbacks independently of closing the
connection. The maintainer excluded SDK bugs from this PR. The HTTP-only
admission boundary remains in effect. The mixed-transport case can return
for review when the SDK exposes delivery provenance. Arca records the probe
in `prep-review-electric-fallback.log` at seed 2209, path `0:0`.

## Oracle review findings

The expanded overlap selection produced ten failures and twelve passes. The real SDK selection produced ten failures and one pass. Two independent oracle reviewers identified further missing checks.

- The real covered witness now shares its reach and cleanup epilogue with the ordinary histories. It compares the final subscriber fold, durable continuation, and whether the tab requested a full snapshot.
- The controlled comparison now requires the exact covered response and the successor delivery. It checks the final durable compatibility and provider position. Missing-observation calibrations and a cold opener still need executable evidence.
- The overtaken-read fixture still needs an authored suffix for each legal continuation and an explicit observation of the original certified SQLite result. A repair can avoid that read and preserve the public law.
- The held notice must release while the subscriber stays attached. Add a fresh peer write and an invalid mixed successor at an established position. Check both elements of the mutation relation tuple against the ordinary-delivery control.
- The SDK witness must compare rows and position at each durable write. A mutant that stamps the second endpoint on the first commit can pass the final comparison if it still applies the second row. Add a fresh opener between commits, preserve the subscriber fold and every later publication, and calibrate a corrupt intermediate position.
- The SDK driver needs a nonempty JSON startup and an actual fallback response with distinct HTTP offset and global LSN. Observe consumption of the coalesced wire chunk. Remove the `AbortSignal.any` property in the compatibility fixture and exercise a pending wait across cancellation or replacement.
- Register the real Chromium and provider receiving comparisons through `oracleProperty` and verify cross-package mutation ownership. Keep the existing Playwright witnesses. The current repository gate requires the compatible receiving path before production edits.

## Current integration checks

Arca passed the selected persistence, DB replay, Query, Electric adapter and Node Browser lanes. The full live Electric run passed 40 of 43 scenarios. Two failures reproduced the new held-notice defects. The seven-Collection close comparison recorded a second reconciliation ID in the broad run. The isolated replay passed. The Chromium follower lane passed six of ten cases. The remaining four stopped at test or page startup timeouts. Changed-file lint passed on both the raw branch and the integrated checkout. The integrated Browser type check and registration exception check passed. The broader controlled Electric rerun and the raw mutation sample lack final results.

## Electric transport and overlap evidence

- **Law.** Certified eager HTTP overlap preserves established rows, applies a valid successor, and rejects an invalid successor without publishing any of its writes. A retired provider stops and an externally cancelled source rejects its waits. The November 25 decision and the Electric cleanup and resume contract govern these comparisons. [Source publication law](issue-2209-investigation.md) · [Electric contract](../../collections/electric-collection.md#cleanup-and-resume-safety)
- **Reach.** Node receives controlled SQLite and coordinator histories for a held insert, a held update, an overtaken position read, and an ordinary-versus-covered mutation relation. The live receiver uses PostgreSQL, Electric, and Chromium OPFS. It holds the notice for the actual SQLite row version, varies the provider action and successor validity, then releases the notice while the subscriber stays attached. Both campaigns reached each of the four live constructions in five histories in the repaired run. The SDK comparison on Node and Chromium reaches coalesced SSE, ordinary HTTP, fallback, option precedence, cancellation without the optional abort method, and pre-aborted startup.
- **RED.** `covered-native-prep-v8.log` records both campaigns exposing the unseen row, omitted field, overtaken read, and wrong relation independently. `covered-delivery-prep-v2.log` records the live insert and update failures with their original operation preserved. The unported parent reports generic abort for waits on an invalid mixed successor in `covered-delivery-red-v2.log`. The unported parent passes all 28 Node SDK tests. The integrated candidate loses the second SSE row and fails startup with `AbortSignal.any` missing.
- **GREEN.** `native-overlap-candidate-v1.log` reports 90 selected Node checks passing, including the neighboring recovery-notice, retired-provider health, and existing unknown-partial controls. `covered-delivery-prep-candidate-v1.log` reports all 19 live Chromium checks passing, including the cold opener. Both transport runs in `sdk-transport-{node,opfs}-candidate-v1.log` pass 28 of 28. The existing Playwright suite passes all 58 tests, and the Electric adapter package passes all 2,200 tests.
- **Mutant.** The SDK check rejects enabling HTTP admission for SSE and starting the provider with a pre-aborted signal. The native comparisons reject disabling HTTP admission when `AbortSignal.any` is absent, using the deprecated flag over an explicit false option, relaying cancellation only to the first provider, skipping certified baseline restoration, and dropping the covered callback's relation schema. The first two mutations violate the durable-position check. The comparison runner initially reported an undeclared shrink state for them. The corrected reach rule preserves the semantic rejection. Arca logs use the `electric-mutant-` prefix.
- **Limits.** Shared admission uses only HTTP-only descriptors. An SSE-enabled SDK subscription can switch to HTTP fallback without attaching request provenance to each callback. The SDK fixture covers settled SSE publication and does not assign authority to the intermediate SSE cursor. Mutation samples and the broader follower checks are separate evidence.

The shipped size comparison against `d3aec600` measures the full integrated
branch. Gzip changes are +1,197 bytes for Electric, +2,078 bytes for SQLite
persistence core, and −123 bytes for the typical app. The Electric repair
reuses the existing atomic SQLite restore operation, consolidates change
handling, and passes admission mode to the callback instead of maintaining
a separate mutable guard. The additional path obtains the certified rows
before a partial update can use an obsolete baseline.

The queued-writer fixture previously tried to drain host work while it held
the lock that prevented the fast write from completing. It now samples the
durable state with that lock held and releases the lock before draining.
Both selected schedules pass on the repair and reject the unmodified parent.
The coalesced schedule also rejects omitting the SQLite guard at the durable
checkpoint. The paged schedule passed that mutant. Arca logs use the
`queued-writer-` prefix.

The final native run passes all 581 tests, including the corrected writer
histories. The guarded replay runner passes the original covered-update
counterexample at seed 2209 and path `0:0:0`. Changed-file lint and both
adapter type checks pass. The Chromium follower retry passes the fixed
and random constructions, the SIB002 history, and its determinism check.
Each construction reached all 23 declared states in five histories.

The package-wide Electric mutation runner has a provisional baseline with
one failing oracle file, while the direct Electric suite passes. The
cross-package runner refuses the nested source path and does not discover
the Browser owners from the repository-root invocation. The semantic
mutation checks above use the actual owning drivers.

## Follower settlement and journal repair

The production candidates for this verification are `persisted.ts` SHA-256
`46f53b30c1c556f2fb96c84509e1365e1bd34b58bacc251c82c8473cf578085b`
and `sqlite-core-adapter.ts` SHA-256
`3c3025f9a6fd192286623fb66719978a5c4e6a1d32578609c7104491a45387b6`.
The pre-repair persistence source in the combined overlay is `persisted.ts`
SHA-256 `a4e84d1e104dad0343698f6951ec0e65fba9cce1f9bc93ce28ef16b123a688fd`.

- **Law.** A retained follower load settles with the current acquisition at
  its applied row. Retirement ends the failed demand's effect on other
  callers. A journal recovery may publish a later coherent source prefix and
  must preserve publication order after that point. The #2139 retained-demand
  and #2128 applied-settlement decisions and the October 30 raw Collection
  publication decision govern the comparisons.
- **Reach.** The native follower histories hold the actual SQLite rotation
  before binding, retain or retire the failed demand during an apply turn,
  and deliver a notice after a missed deletion and reinsertion. A second
  journal history holds the pull result while later writes advance SQLite.
  The Node fixed and random constructions and the Chromium fixed
  construction each reach all 31 declared states five times. The live
  PostgreSQL, Electric HTTP, and Chromium journal receiver reaches the
  reinsertion history in both campaigns.
- **RED.** The native Node and Chromium v5 runs report a rejected retained
  caller, a retired failure inherited by a different caller, and a raw
  publication behind the already observed head. The live journal receiver
  reports the rewind on the same pre-repair source. The old-owner error
  during indexing, current-owner failure, retained failed-demand, and
  durable deletion controls distinguish the allowed outcomes.
- **GREEN.** All 52 selected Node follower and installed-SDK checks pass.
  The live journal receiver passes its fixed and random constructions, its
  missing-reach calibration, and its determinism check. The five nearby
  DB replay, publication and health files pass 904 checks. The final
  Chromium random follower rerun is tracked separately from those passes.
- **Mutant.** Reinstating the obsolete-route rejection, using a retired
  demand's failure unconditionally, or replaying each old delta after a
  fresh read fails the native follower judgment. On the current production
  source, dropping the published row version fails at `journal recovery
  publishes source revisions in order`. The earlier version had a second
  position update that independently triggered a later gap read. The
  current source removes that redundant update.
- **Limits.** The real journal histories exercise SQLite, with two or
  three tabs and defined source and notice cuts. The exact scheduling
  mutation at the transaction-notice guard still awaits disposition.
  The mixed-transport SDK case remains outside the agreed HTTP-only scope.

Reproduce the final Node, live journal, and related startup checks with
the respective PostgreSQL/Electric fixture environment where needed:

```sh
pnpm --dir packages/browser-db-sqlite-persistence exec vitest run \
  --coverage.enabled=false --typecheck.enabled=false --maxWorkers=1 \
  tests/follower-rotation-node-oracle.test.ts \
  tests/electric-source-delivery-sdk-oracle.test.ts
pnpm --dir packages/browser-db-sqlite-persistence exec vitest run \
  --config vitest.electric-oracles.config.ts --maxWorkers=1 \
  electric-interleaved-delivery-oracle.browser.test.ts -t 'journal gap'
pnpm --dir packages/browser-db-sqlite-persistence exec vitest run \
  --config vitest.electric-oracles.config.ts --maxWorkers=1 \
  electric-source-prefix-oracle.browser.test.ts
```

The receiving inventory found the 30 finite #2281 startup cases after
the production candidate had been assembled. Those cases still ran in
Playwright. Their compatible Vitest registration uses the same histories,
installed SDK, PostgreSQL source query, and Chromium observation cuts. It
preserves the Playwright witness while the migration is verified.

The original reset-position reversion fails the migrated comparison in both
membership directions with an explicit resume position. The initial-offset
controls pass. All 30 Playwright cases also pass. The package-root Vitest run
passes all 32 checks, including the 30 histories and the framework checks.
All 30 histories reach the source-head comparison, all 26 incompatible-cache
histories reach cached publication before replacement, and all 10 interrupted
histories observe the durable reset after cleanup. The updated Vitest driver
checks that cached rows stay visible before replacement and that the durable
reset and cached rows survive cleanup of the interrupted tab. The drained
controls check source convergence. The overlapping HTTP receiving properties
separately check when a full snapshot is unnecessary.

`pnpm size:compare --base d3aec600 --packages
db,electric-db-collection,db-sqlite-persistence-core,browser-db-sqlite-persistence
--files` measures changes of −77, +1,197, +2,366, and +16 bytes gzip,
respectively. The typical app shrinks by 123 bytes gzip. SQLite persistence
adds the follower settlement paths and a shared read transaction for subsets,
retained keys, metadata, and the published row version. The read replaces
per-delta recovery with one observation of the durable rows. Removing the
redundant coordinator position update retains the independent published row
version that the watermark mutant tests.

## Additional mutation evidence

The seed-2139 matched persistence sample preserved the same stable-key kill
for omitting the cache-generation rotation branch. Five selected keys did
not receive kill credit in that run. Targeted challenges subsequently showed
the following public or adapter-boundary failures on the current production
source:

| Production mutation | Independent observation on the mutant |
| --- | --- |
| Start a transaction-notice flush while eager reload still holds its captured baseline (`M3189`, earlier `M2972`) | A real SQLite peer replaces or deletes the row. The public subscriber then sees the older held revision again. Both generated campaigns reject the rewind. |
| Admit a successful journal reply after the sync run cleaned up (`M3324`) | The retired run starts SQLite reads after cleanup. Both full-reload routes reject it. The paired delta routes retain their controls. |
| Drop the scoped-recovery check before reloading active subsets (`M3642`) | A real SQLite journal gap for off-demand peer writes removes the current provider's row. The active query loses a row it still owns. The contiguous notice control passes. |
| Admit a peer notice after a terminal storage failure (`M3166`) | The crashed run starts new storage reads after the peer commits in a later term. The original storage failure still governs the public crash. |

Forcing the obsolete-reply wait to continue (`M674`) and dropping the
claim recovery check before follower settlement (`M703`) timed out in both
matched reports. The focused native Node rerun times out on `M674` and passes
with `M703`. Neither result establishes a comparison kill. The raw
publication sample also remains provisional because some baseline owners fail
without a mutant.

Two Chromium random constructions reached a later owner write after a failed
demand was aborted or released. The Collection crashed with `database is
locked` before it applied the owner’s row. The release comparison reported the
semantic mismatch under seed `1560763820`, path `1`. A separate focused run
reproduced it once in 64 histories. The first failed SQL statement was the
follower’s cache-claim `SELECT`. At that cut another tab held the OPFS access
handle, a third handle request was pending, and the elected owner held the
database-wide writer lock. A second receiver trace captured native
`SQLITE_BUSY` in `sqlite3.step` with a VFS handle acquisition queued. A raw
SQLite control with three OPFS connections, the claim-style join, and
overlapping transactions completed 8,100 operations without reproducing it.
This was an open contention failure at that checkpoint. The later
[OPFS lock-admission evidence](#opfs-lock-admission) records its repair and
bounded receiving results.

## Metadata during journal recovery

The missing-row oracle failed on both the pre-repair overlay and the atomic
journal candidate. A source deletes a cached row and sets metadata in the same
commit. That metadata remains readable in the sync run and absent from SQLite
under D16. A later keeping update recreates the row without writing metadata
under D9 and D18. Both implementations process the receiver’s own delete as a
peer write. A later notice for another key then clears the source value. The
native trace correlates the delete in the recovered journal with the exact
transaction ID issued by the receiver.

The fixed and random native constructions also fail at the source metadata
read when an older, genuine peer write is missed before the local replacement.
The reverse history verifies that a genuine later peer replacement does win.
Another history misses an insert and a delete for a row the receiver never
held. The next real commit repeats metadata on a different key. Both seeds
reach a named journal and reject retaining the deleted key’s run-local
metadata even though the durable rows and exposed row values agree.

D11 governs the named peer writes. D16 keeps metadata from an absent row
local until a source delete or replacement. The SQLite recovery driver uses
a journal limit of zero for the interruption schedules. Its read and
application holds receive a real unnamed response under D15.

The first repaired run passes all 14 selected Node SQLite and controlled
comparisons. The four exact source mutations that reclassify a local echo,
ignore a newer local writer, ignore a newer peer writer, or omit the unheld
row’s metadata clear each fail at `metadata.row.get`. These histories use
one sync run and a shared Node SQLite database. They exercise both elected
roles and preserve the separate full-reload interruption controls.

With the metadata repair, the production gzip differences against `d3aec600`
are DB −77 bytes, Electric +1,197 bytes, SQLite persistence core +2,645 bytes,
and Browser persistence +16 bytes. The typical app is 123 bytes smaller.

The Chromium contention probe holds a genuine owner SQLite transaction while
the follower retires one demand and the old generation reads through its
live claim. It produces actual `SQLITE_BUSY` on both readers. A separate
probe exposed a recorder error when two committed writes carried the same row
value. The driver now uses the exact later commit’s token and waits for its
applied receipt or the public crash. Both native Node campaigns pass with
the repeated-value history.

The complete startup-crossing journal now supplies named reach evidence to
the session model. D15 is applied only when the response lacks that
authorship. The model already enacts the current source commits and genuine
peer writes. The previous recorder incorrectly applied an additional unknown
storage fold merely because the complete reply contained a cached startup
transaction. Independent review accepted the input distinction. All 121
checks in the four affected metadata files pass, and all four source
mutations still fail under the corrected input classification. The metadata
receiver serializes its complete-journal observations. The distinct
publication witnesses exercise snapshots that overtake the returned journal
and compare the public row order.

## OPFS lock admission

- **Law.** A transient SQLite BUSY before an autocommit statement returns a
  row permits retry of the same prepared statement. The connection preserves
  bindings, completed statements, returned rows, durable writes, request
  order and close order. An explicit transaction or a statement that already
  returned rows retains its failure. SQLite’s `sqlite3_step` and
  `sqlite3_get_autocommit` contracts and the existing worker request-order
  contract govern the comparison.
- **Reach.** The controlled real-WASM driver constructs seven states in both
  campaigns. They include a prior non-idempotent statement, distinct prefix
  and target query results, bound parameters, `INSERT ... RETURNING`, an
  exhausted lock, failure after a row, and automatic rollback of an explicit
  transaction. The second VFS handoff stays pending until the worker receives
  close. The real Chromium receiver overlaps an old generation’s live-claim
  read and follower retirement with a held owner transaction.
- **RED.** Unchanged production fails eight fixed/random WASM comparisons at
  their result checkpoints. The registered native contention property fails
  all six selected fixed/random comparisons at the old claim’s read. The
  public assertion is recorded before cleanup. A failed tab can also time
  out during cleanup, whose diagnostic remains attached to that assertion.
- **GREEN.** The repaired worker passes all 65 WASM checks and all 12 native
  contention checks. The compatible Chromium request-order registration
  passes all 33 shared histories and framework checks. The original
  Playwright receiving witness also passes.
- **Mutant.** Omitting the retry fails the result and binding checks. Checking
  autocommit only after the error fails the explicit rollback comparison.
  Retrying after a returned row fails the partial-result comparison.
- **Limits.** The worker retries once, inside the current request. The native comparison
  exercises Chromium with the pinned wa-sqlite dependency, three connections,
  and the authored transaction overlap. It supplies no browser-matrix or
  universal fairness proof.

## Raw retirement observation

The eight-key raw-publication sample at seed `20261030` preserves all seven
earlier comparison kills. Its one surviving mutation bypasses
`removeTruncateReplayParticipant`. The existing lifecycle driver drained
Promise callbacks before observing subscription status, which let an aborted
acquisition repair the incorrect state before comparison.

The new `subscription-lifecycle.release-return` property keeps a fulfilled
peer demand while releasing the sole pending replay demand. The independent
lifecycle reducer requires public subscription readiness at release return,
under the architecture’s immediate retirement law. Both campaigns pass and
the exact mutation fails with `loadingSubset` instead of `ready` at that cut.
The generated histories vary retired key, previous replays, cancellation and
the retired result. Only manual cancellation retains transport for an actual
late delivery. The missing-reach calibration verifies the immediate cut.
The wider mutation reports remain provisional because a separate owner hits
the runner’s `Digest already called` failure during baseline execution.

## Pending anchored progress allowances

The following two required production guards have executed timeout evidence.
Their omission makes the existing generated histories repeat immediate
microtask work indefinitely. The contract permits implementation scheduling
freedom and supplies no finite private-turn limit. Independent review found
no distinct finite wrong row or error outcome for either mutation. Both
guards remain covered by their existing legal histories and remain required.
Neither mutation receives comparison-kill credit, and neither allowance has
been granted.

- Historical `M674` has stable key
  `src/persisted.ts#PersistedCollectionRuntime.waitForRemoteSubset:if-false:if ( sequence === this . scopedRecoverySequence ) break`.
  The obsolete rejection keeps taking mutex turns while the fresh owner's
  task needs to deliver its reply.
- Historical `M703` has stable key
  `src/persisted.ts#PersistedCollectionRuntime.applyLeaderCommitsBeforeReply:if-false:if ( this . hasExpiredCacheClaim ( ) || this . cacheClaimRecovery ) { await this . ensureCacheClaimActive ( ) }`.
  A successful old reply arrives after claim expiry with an empty notice
  queue. Omitting renewal leaves the reply loop waiting while starving the
  renewal timer.

## Continued progress investigation after the declined allowance

The maintainer declined an allowance for `M674` and requested further
investigation. No allowance is used by the following repairs. The preceding
timeout results remain historical evidence, not comparison kills.

The pre-edit production overlay is still based on `d3aec600e`; its
`persisted.ts` SHA-256 is
`28dc7a211065001dada88845ec92e0d7a8ffbafc543153935e5947ef78fcec8e`.
The combined settlement candidate has SHA-256
`ee3f9cccfff3d3536887b30a5fb6e7d648774f539185da67eec9d3c9d3891523`.

### Obsolete rejection and overlapping rotations

- **Law.** A retained caller follows the current elected follower owner's
  applied result. Obsolete transport cannot replace its rows, failure, or
  health. An ordinary unchanged-route failure must still reject. A recovery
  that establishes no current rows cannot manufacture successful settlement.
  Authority: #2139, #2128, applied settlement, and the maintainer's decision
  to preserve public behavior rather than private implementation steps.
- **Reach.** `persistence.follower-retirement` constructs two overlapping
  recoveries at either cache binding or index setup. It delivers the original
  rejection before or after supersession and supplies current rows or an
  exact current error. Fourteen declared states include unchanged-route,
  unmanaged-recovery, and local-owner controls. Each campaign records five
  constructed and four generated reaches per state. Every complete generated
  trace checks its required states; fourteen missing-state calibrations pass.
- **RED.** A one-turn wait rejects the retained caller while the replacement
  remains held. An unconditional catch-return also fails: unmanaged recovery
  and local-owner takeover can fulfill without establishing rows. These are
  semantic comparison failures; the earlier fixture-created refresh loop and
  missing property registration were setup failures and receive no RED credit.
- **GREEN.** The unchanged production and the nested-settlement candidate
  each pass all 22 retirement checks. The candidate sends obsolete rejection
  through the existing current-owner settlement path, then permits success
  only after an actual rotated follower handoff. The outer caller keeps its
  original applied-receipt cursor. The obsolete no-op mutex polling loop is
  removed.
- **Mutants.** On the combined source, omitting rejection handling or its
  current-owner wait fails `original callers wait through overlapping
  rotations`. Permitting a local owner or unchanged route to count as a
  follower handoff, and swallowing every current error, fail `a failed
  retained acquisition cannot become successful settlement`. All five fail
  public comparisons in the fixed campaign; none relies on a timeout.
- **Limits.** The new two-overlapping-rotation schedule is a controlled core
  history. The separate native Node and Chromium receivers exercise actual
  coordinator routing, pre-binding and index-held rejection, original caller
  settlement, retirement, and applied receipts. Their combined-source runs
  are recorded separately below when complete.

Reproduction command: `pnpm --dir packages/db-sqlite-persistence-core exec
vitest run --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
tests/persisted-oracle.test.ts -t persistence.follower-retirement`.
Arca logs: `prep-review-v4-overlap-v4-{baseline,bare-return,nested-settlement}.log`,
`prep-review-v4-overlap-one-turn.log`, and
`prep-review-v6-mutant-{omit-handler,omit-current-wait,allow-local,allow-same-route,swallow-current}.log`.

### Claim admission at follower settlement

- **Law.** Claim loss during reply processing cannot settle a caller from
  obsolete evidence or an older generation's retained failure. A genuine
  transient renewal error rejects with that exact error while preserving the
  acquisition and already applied rows. Successful renewal retains the normal
  applied result. Authority: #2139 item 7, #2128, the persisted cache claim
  contract, and applied settlement.
- **Reach.** `persistence.follower-reply-rotation` separately constructs direct
  loads and compiled live queries, with expiry before reply admission and
  after a validated durable read whose adapter scope is still held. Each of
  its four states has five guaranteed constructed reaches in each campaign.
  `persistence.follower-failed-claim-expiry` constructs a retained previous
  failure followed by current owner rows or its exact error.
  `persistence.follower-reply-renewal` constructs genuine renewal failure and
  success. Those latter two owners judge direct loads. Generated-state checks
  and missing-state calibrations enforce all eight states.
- **RED.** Removing entry admission now rejects with the obsolete failure at
  `expiry retires the prior reacquisition's error`. Removing post-flush
  admission fulfills the old result at `expiry after the flush cannot settle
  the old result`, before the new owner supplies evidence. Both direct and
  compiled after-scope constructions reject that mutation. Its finite failure
  also confirms entry admission saw a live claim at the distinguishing cut.
- **GREEN.** All 47 checks pass both unchanged production and the explicit
  post-flush admission candidate. Instead of passively repeating while expired,
  the candidate admits the claim and flushes again. It preserves admission
  before inspecting an older retained failure. It adds no retry deadline,
  private-turn count, or unconditional renewal of a still-live claim.
- **Mutants.** Both exact admission omissions fail public comparisons again on
  the combined source (eight failed checks apiece). Thus the stable entry
  anchor formerly called `M703` now has a semantic kill. The removed `M674`
  loop anchor is replaced by the independently checked handoff above.
- **Limits.** Controlled clock and adapter scope; no automatic retry-count or
  private scheduling promise. The original run budget of 12 is preserved.

Reproduction command: `pnpm --dir packages/db-sqlite-persistence-core exec
vitest run --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
tests/persisted-oracle.test.ts -t
'persistence.follower-(reply-rotation|reply-renewal|failed-claim-expiry)'`.
Arca logs: `prep-review-v5-claim-{baseline,candidate,entry-mutant,post-mutant}.log`
and `prep-review-v7-final-claim-{entry,post}.log`.

Independent oracle review corrected per-generated-history reach enforcement,
per-consumer reach, contract prose, and the health recorder's error-cause
projection before production integration. It found no remaining source-review
blocker. Core and DB test typechecks and changed-file oracle lint pass. The
complete integrated core and native receiving runs remain in progress at this
entry; these focused results do not claim their completion.

## Admission resumption and notice-order enforcement

The progress investigation above uses no maintainer allowance. The integrated
follower candidate passes 56 native Node routing/follower checks and 23 Chromium
follower checks. The full core run passes 5,154 checks and encounters 46 failures
in two files that use Arca's old SQLite CLI. Repeating those two files with the
prepared current SQLite CLI passes all 64 checks. These results belong to
`prep-review-v6-{core-all,node,chromium}.log` and
`prep-review-v15-cli-rerun.log`; they are not a GREEN claim for the later
subscription repair below.

### A parked demand needs its own resumption

- **Law.** A live demand admitted before a replacement sync returns its loader
  receives its current applied result. Once the controlled host and provider
  have no remaining input, that caller cannot remain stranded with its row
  absent. Prior demand, a replacement snapshot, and source Collection readiness
  are independent conditions, not prerequisites. Authority: architecture laws
  10 and 16 and its detached-waiter contract. The glossary separately permits
  `reload()` to remain pending without a snapshot or `markReady()` even while
  demanded subsets finish.
- **Reach.** The lifecycle owner's `subscription-lifecycle.loader-quiescence`
  companion constructs all 32 combinations of restart/reload, native/delayed
  microtasks, replacement readiness, prior demand, and replacement snapshot.
  Every profile has its own declared state, fresh construction and missing-state
  controls. The run budget remains eight. Generated histories retain randomized
  keys, revisions and finite provider delays. The driver observes actual callback
  inputs and compares caller settlement, subscription readiness and complete
  keyed rows before testing reach. A missing acquisition therefore produces a
  public-result mismatch instead of being hidden by missing timer reach.
- **RED.** On the unchanged subscription overlay, clean run
  `prep-review-v22-loader-red.log` records 15 direct semantic failures and 12
  bound calibrations blocked by their failing clean baseline. An unshrunk
  eight-profile inventory rejects six profiles and passes both restart-ready
  controls (`prep-review-v24-loader-inventory.log`). The first repair resumes
  detached demand through truncate setup. Its guarded version passes 739
  affected checks, but the expanded oracle rejects it: the 32-profile unshrunk
  inventory has eight absent-demand reload failures and 24 passing controls.
  Both campaigns reject that narrower repair in
  `prep-review-v30-loader-red.log`; its 35 failures comprise 19 semantic
  failures and 16 blocked calibrations. The fixed inventories reuse the exact
  companion driver, model and check and preserve original profiles when
  shrinking crosses profile boundaries.
- **GREEN.** The replacement schedules one resumption when a demand actually
  parks, using its captured sync-run generation and the existing resumption
  guards. It adds no polling loop. The complete affected run passes 853 checks
  in 14 files, including both campaigns, all 32 constructions, their
  calibrations, release/reentry tests, raw publication and compiled replay
  neighbors (`prep-review-v32-loader-green.log`). DB test typechecking passes.
- **Mutant.** Removing the admission resumption fails public comparisons.
  Requiring source Collection readiness also fails; demand settlement does not
  wait for the progressive source's full sync. Logs
  `prep-review-v33-loader-mutant-{omit-admission,require-ready}.log` distinguish
  those semantic failures from blocked bound calibrations. The earlier
  truncate-only repair is a third rejected design.
- **Limits.** This companion judges finite host quiescence at the controlled
  core/direct-subscription boundary. The normal host retains native Promise
  and microtask semantics. The delayed host is a scheduling calibration, not
  independent real-host evidence. Infinite activity still produces a host or
  runner diagnostic, not a comparison kill or a public response deadline.

Independent author and fresh reviews read the complete glossary, rubric,
architecture and primary lifecycle grammar. The fresh reviewer found the
absent-demand case before the admission-side production edit, and reviewed the
expanded oracle before that edit. The first unguarded truncate-side attempt
failed the existing reentrant-supersession regression; that failure is retained
in `prep-review-v25-loader-green.log`, not reported as GREEN. A tar transfer
also introduced an AppleDouble test file in v21. Its transform error supplies
no product evidence; v22 removes it and retains the semantic failures.

Reproduction command: `pnpm --dir packages/db exec vitest run --maxWorkers=1
--coverage.enabled=false --typecheck.enabled=false
tests/collection-subscription-lifecycle-history-oracle.property.test.ts -t
subscription-lifecycle.loader-quiescence`.

The final subscription source has SHA-256
`f7204ef5cc47ee374dfae5235b68041e3bc7f046fc362b07c53ff54e8603d1fe`.
The formatted companion has SHA-256
`4f97092a71afd29e7cf6e18a35f5b1fb7c207e36b42c9eafeb38f2c514671c38`.
These are overlays on the integration target `d3aec600e`.

### Deferred notice order must preserve applied settlement

The older coverage-map claim that moving a deferred notice behind later notices
fails 12 reset-publication cells did not reproduce: the current original and
mutant each passed 330 such checks. Coalescing does not require that intermediate
publication sequence. The improved owner instead tests the established applied
settlement law, without imposing a private queue order or turn count.

`persistence.persisted-read-notice-settlement` constructs two through five
notices with randomized complete owner rows, demand limits and delivery delays.
At an unrelated held scan, it permits a pending caller or successful settlement
with the complete authored owner row. Final settlement must carry that row.
The row is captured at actual fulfillment, so eventual restoration cannot erase
premature empty success. Both campaigns enforce each count's reached state.

The controlled coordinator supplies protocol-valid conservative reload notices;
the native follower owners separately supply actual coordinator evidence. Fresh
review found that the driver originally required a rejected adapter scope even
though a lawful preflight could avoid it. The corrected driver accepts either
that held rejection or settlement of the cancelled unrelated load. Neither
choice changes the public comparison.

The corrected baseline and remote-demand neighbors pass all 60 checks. Moving
the deferred notice with `unshift` replaced by `push` gives nine direct semantic
failures at the held-scan caller comparison and three blocked bound calibrations.
The two-notice neighbor passes. Disabling the fixture's rejected-scope hold
passes all 23 notice checks, and the trace explicitly records settlement with
no held rejection. Logs: `prep-review-v26-notice-{baseline,mutant,fallback}.log`.
The driver SHA-256 is
`1d75896ce9bdd032aa098597125941d0859ae8c6def475fb0ac826ae55a1dad0`.

### Rubric outcomes for the resumption and notice additions

| Requirement | Outcome and evidence |
| --- | --- |
| ORC-001 | Existing applied-settlement, parked-caller and reload authorities are named beside each independent judgment; no new product deadline or scheduling promise. |
| ORC-002 | Resumption predicts keyed demanded data and public outcomes directly; notice settlement reuses the follower owner's independent pending/applied model. Neither computes expectations from runtime queues. |
| ORC-003 | Contract, model, grammar, production driver, observation and check have adjacent prose in each named companion and its registrar. |
| ORC-004 | Optional prior demand, snapshot and readiness reconstruct the original and narrower-repair counterexamples. Removing an axis admits a demonstrated wrong repair. Keys, revisions, delays and two-to-five notices are bounded explicitly. Released demand and unresolved provider input are outside the successful-quiescence premise. |
| ORC-005 | Real Collection/subscription methods run under the stated controlled host; the public caller, row snapshot and readiness are compared at host quiescence or the held/final settlement cuts. No unresolved missing provider-input hypothesis remains for these successful histories. |
| ORC-006 | Omitted admission, readiness-gated admission and truncate-only resumption are rejected. Reversed notice requeue rejects premature empty success. Blocked calibrations and runner/setup failures are recorded separately. |
| ORC-007 | Each owner runs the same grammar, budget, driver and comparison in fixed and random campaigns. The direct replay check is recorded separately with its exact seed/path/unit. |
| ORC-008 | The resumption model projects only retained/new logical demand and authored rows; it copies no replay state. Optional snapshot and readiness remain distinct because they decide the public reload promise. The notice addition changes no follower reference state. |
| ORC-009 | Shared glossary terms identify demand, sync run, Collection/subscription readiness, applied settlement and public snapshot. The host-quiescent projection explicitly omits acquisition ordering and graph publication. |
| ORC-010 | Primitive observations precede cleanup. The framework retains an already-recorded semantic violation and attaches teardown errors; infinite host activity remains a distinct runner failure. |
| ORC-011 | No unresolved hypothesis identifies a semantic mistake shared by these independent final-value models and production. The optional failure-at-loading probe compares baseline and candidate public behavior without imposing an unsupported loader-admission ban. |
| ORC-012 | This versioned record pins source identities, failed repairs, fresh reviews, commands, finite evidence and limits. |
| ORC-013 | Readiness absent/present and demand/snapshot absent/present discriminate the reusable resumption boundary. Two notices pass while three-to-five reject the exact requeue mutation. |
| ORC-014 | Claims are controlled core receiving claims. Native follower and real Electric/Chromium evidence retain their distinct owners; conservative fixture invalidations do not imply native authorship. |
| ORC-015 | Every resumption profile and notice count has a fresh randomized construction, an actual reached-state observation, a per-generated-history check and a missing-state calibration. Passing normal campaigns enforce their guaranteed minima. |
| ORC-016 | Repository oracle registrations use `oracleProperty`. Temporary unshrunk inventories are ordinary scratch tests that reuse the same model/driver/check and are not shipped as new oracle owners. |

## Final source checks

The final-source resumption mutations produce 40 direct semantic failures for
omitted admission resumption and six for readiness-gated resumption. Their 36
and four blocked bound calibrations are separate results. None of those kills
uses a test timeout. A captured RED replays as one passing test on the repair,
with 360 unrelated registrations skipped:

```sh
TANSTACK_DB_ORACLE_SEED=20261130 \
TANSTACK_DB_ORACLE_PATH=0:1:1:1:1 \
TANSTACK_DB_ORACLE_PROPERTY=subscription-lifecycle.loader-quiescence \
TANSTACK_DB_ORACLE_UNIT='random seed: reach reload quiescence with native host with markReady, without retained demand, with snapshot' \
pnpm --dir packages/db exec vitest run --maxWorkers=1 \
  --coverage.enabled=false --typecheck.enabled=false \
  tests/collection-subscription-lifecycle-history-oracle.property.test.ts \
  -t subscription-lifecycle.loader-quiescence
```

The final eight-key raw-publication mutation sample at seed `20261030` retains
all seven earlier kills and rejects the former retirement survivor. All five
baseline oracle files pass; the report has zero nondeterministic tests and zero
gaps among these eight selected keys. The exact
[stable-key comparison](2026-11-30-follower-raw-stable-comparison.json) preserves
every before/after disposition. This is a partial sample, not an exhaustive
package audit.

The pinned tool's matcher recorder attempted to hash assertions after their
test's digest had ended. A private diagnostic copy ignores matcher capture
outside an active test. No shipped dependency changes. A deliberately failing
`afterAll` remains a failing baseline with its exact sentinel under that copy;
the repair removes the recorder crash without making failed cleanup pass.
The stock-tool failure and the corrected-tool results remain distinct evidence.
The final sample uses the same seed and stable keys as its earlier baseline
(`prep-review-v34-raw-stable` and `prep-review-v5-raw-tool-before`).

The exact local overlay of 111 modified/new files was checked by SHA-256 before
the final formatter and quality checks. Changed-file oracle lint, DB test
typechecking and core typechecking pass on that overlay. Formatting preserves
the production hashes above. The final native Node routing, follower and
installed-SDK run passes all 97 checks; the primary persisted owner passes
1,952 checks with its one existing todo. The final Chromium rerun is tracked
separately in `prep-review-v37-chromium.log`; its completion is not implied by
these Node or controlled-core results.

`pnpm size:compare --base d3aec600 --packages
db,electric-db-collection,db-sqlite-persistence-core,browser-db-sqlite-persistence
--files` reports gzip differences of DB −64 bytes, Electric +1,197, SQLite
persistence core +2,655 and Browser persistence +16. The ordinary app is 112
gzip bytes smaller. The package total grows 3,804 gzip bytes. Source changes
add 1,547 lines and remove 564; tests and receiving fixtures add 19,283 and
remove 2,336; contract/review Markdown adds 1,611 and removes 96 before this
final evidence entry. These line counts describe change weight, not coverage.

The raw subscription repair removes retained replacement-row machinery. The
Electric repair shares its certified-row restore and reduces mutable admission
state. The follower repair reuses its current-owner settlement path and removes
obsolete-rejection polling. Atomic journal recovery replaces per-delta public
reloads with one durable snapshot while preserving named source metadata.
Those reductions do not offset the full persistence/source-order repair in
shipped package bytes. The scoped invariants, source evidence and SQLite retry
remain because their independent comparisons reject their omission. No comment,
name or formatting was shortened to change the size result.

A final failure-reentry hypothesis was withdrawn after four bounded histories
ran on both the original and repaired admission scheduling. The public records
are identical: failure before admission parks the caller; failure after
admission preserves the exact source error and serves either the coherent row
or the provider's exact rejection. The contract does not retroactively park a
previously admitted demand. A universal ban on loader admission after that
reentrant signal would require a new decision; no such rule is introduced.

## Final audit: atomic active-subset reload

The last todo was not dismissed as an older test. It names R5-007, the unchecked
atomic active-subset full-reload gap from #1846 (`510cb538c`). The October 12
#2096 review explicitly retains a peer write between sequential reads and
atomic multi-subset reads as unproved. Neither record supplies an allowance.
The journal-specific atomic read added earlier does not cover ordinary
full-reload notices, full-reload gap replies or resets in the same changed
function.

**Law and authority.** A reload cannot publish rows and source-facing collection
metadata assembled from different atomic durable revisions. The existing
README's “Atomic resume snapshots” contract requires metadata, durable row
version and reset epoch from one snapshot, including with `includeRows: false`.
Every accepted write advances the row version; a schema reset advances the epoch
and may reuse a row version. No-write elections may change term/sequence without
changing the data certificate. No new required adapter method or timing deadline
follows from this law.

**History, receiving paths and observation.** The shared
`atomic-subset-reload-oracle.ts` authors complete revisions independently of
production. Its 24 constructions cross notice/gap/reset, two filtered or
paginated demands, a peer write after metadata or the first subset read, and an
ordinary commit or a real reset/replacement. The reset replacement deliberately
reuses the earlier row version. Native certificates must show an increased row
version at the same epoch, or an equal row version at a different epoch. The
first and later acquisition order, window bounds, order direction and values
remain generated. Both campaigns keep their four-run budget.

Node uses two native SQLite connections. Chromium uses independent real OPFS
workers on the same file. Electron uses real renderer/main IPC and two native
SQLite connections. Matching coordinator envelopes are controlled; this is no
claim about native coordinator delivery. Each actual row publication and the
settled cut compare public rows, subscriber fold and source-facing metadata
before any later peer notice can hide the result. A coherent earlier or later
revision is legal. The model rejects a hybrid and unrelated rows.

**RED before production.** All three receiving paths reject unchanged
`persisted.ts` SHA-256
`8559488c56b233616e1fbb3dad94eaf4b1fb3381fc40ca7dd0ba750f79971959`.
Each full campaign records 50 direct semantic failures, 25 calibrations blocked
by their failing clean baseline, and 27 passing checks. Separate unshrunk
inventories reuse the same driver, model and comparison and reject all 24
original profiles on each host. Typical evidence is revision-two rows published
with revision-one metadata. Logs: `prep-review-v54-atomic-node-red.log`,
`prep-review-v57-atomic-{opfs,electron}-red.log`, and
`prep-review-v58-atomic-{node,opfs,electron}-inventory.log`.

An absent Electron binary was a setup failure. The declared runtime was obtained
from its official release and checksum-verified without changing a dependency.
Two quiet full runs were stopped prematurely because shrinking looked stalled;
they supply no complete-campaign result. Single-history diagnostics then gave
semantic RED on both hosts, and the complete campaigns above were rerun with
visible progress. SQL/page logging remained in diagnostic scratch copies.

Independent review checked the completed oracle and receivers against their
unchanged-production manifest before the production edit. It checked native
reset legality, actual after-return read cuts, bounded demanded membership,
per-publication comparisons, generated reach and calibrations. A held read
never waits for a peer while its own native read transaction remains open.

**First repair and GREEN.** Native adapters use their atomic multi-subset read
for every reload. Legacy adapters retain their existing API: read atomic metadata
and its certificate, read the bounded demands, then check the certificate again.
A changed row version or reset epoch discards the complete attempt. Every read
uses the same captured storage target and claim. This preserves custom adapters
and Electron without a new opcode or a whole-cache fallback. The active-run
repair, SHA-256
`b69d7254aea65863bbbf25a40848824a6575b43a356018e94a8c9444afb6b212`,
passes all 102 checks on each host. Its existing metadata, claim, publication and
snapshot neighbors pass 2,444 checks with the one still-present todo.

**Mutants.** Three separate real-Electron mutations are rejected at the public
comparison: omitting the row-version check, omitting the epoch check, and keeping
rows from a discarded attempt. The epoch case reaches a real equal-version reset;
the retained-row case changes window membership. Each selected run has one
semantic failure and 101 unrelated skips (`prep-review-v62-atomic-*.log`).

**Remaining lifecycle enforcement at this entry.** The new after-certificate
await needs its own ended-run fence. If cleanup starts while that completed read
is held, a changed certificate can currently enter another iteration before the
existing post-loop lifecycle check. A separate retirement family reuses the
native driver and expects zero new adapter-read entries after actual cleanup
starts. It releases the completed read and awaits both the actual hydration
scope and cleanup, without a private-turn deadline. Its reversible history
registration was repaired after a setup-only failure. The Node run reports the
storage-admission violation; real-host campaigns and original-profile inventories
are tracked separately. This entry does not claim that the new retry's lifetime
gap or the whole cluster is closed yet.

### Atomic reload closeout

The retirement inventory rejects all 24 original profiles on each real host at
`adapter admission after cleanup start`, reusing the same model, production
driver and check (`prep-review-v65-atomic-*-inventory.log`). The complete
retirement campaigns also reject the unfenced source. OPFS records 50 semantic
failures, 25 blocked calibrations and 27 passing checks. Node and Electron
additionally report differing diagnostic traces on the faulty source; those
failures receive no semantic-kill credit. The named read-admission mismatches
and unshrunk inventories remain the deciding evidence.

Fresh independent review checked the retirement family before the guard edit.
A captured sync-run generation now fences the start of every retry, so cleanup
cannot turn the returned certificate into another adapter operation. The
metadata-only helper made unused by the atomic read was deleted. Statically
redundant post-read guards were removed only after the compiler established that
the snapshot is assigned on every path that reaches publication.

Final `persisted.ts` SHA-256 is
`a490b8d2913939ff64ebc735c68d8c8121177d20ecc29b76578de8c4b492ead9`.
The final Node run passes both full families, 204 checks. Real Chromium and
Electron each pass the complete retirement family and the active fixed-seed
unit, 103 checks with 101 unrelated registrations skipped. Their full active
families passed 102 checks each on the preceding repair; the final added guard
acts only after cleanup changes the captured generation. The same final source
passes all 2,444 neighboring checks. That run still reports the original todo;
the now-obsolete placeholder is removed after this evidence, and its coverage
entry points to the new shared owner.

Every family retains its four-run fixed/random campaigns and 24 fresh
constructions. Each campaign records five reaches for every constructed profile;
the shared checks also require the actual reached state for every generated
history. Missing-state controls exercise every construction, and wrong-result
calibrations reject hybrid rows or a post-cleanup read. Removing the lifecycle
fence restores the independently observed original defect. The version, epoch
and retained-row counterimplementations retain their distinct semantic failures.

A captured retirement failure replays directly on the repair using its seed,
shrink path, property and campaign unit: one passing check, 203 unrelated skips
(`prep-review-v70-replay.log`). No reseeded full run substitutes for that replay.
Core, Browser and Electron typechecks pass, as does changed-oracle lint. The
last ordinary lint error is an import ordering correction, with its focused
recheck recorded separately. No compiler or oracle rule is disabled.

The final production measurement is DB −64, Electric +1,197, persistence core
+2,699 and Browser persistence +16 gzip bytes. The four-package total grows
3,848 gzip bytes, and the ordinary app remains 112 bytes smaller. The atomic
repair adds 41 gzip bytes to the prior candidate while removing the unused
metadata helper and avoiding a new Electron opcode or required custom-adapter
capability. Tests and receiving fixtures supply the additional proof machinery.

Limits remain explicit: two bounded active demands, controlled matching notice
delivery over native storage/IPC, finite intervening writes or resets, and the
public cuts described above. This is not a latency, internal-read-count,
continuous-writer progress, native-coordinator-delivery or universal-history
proof. Protected seeds, source-write precedence and row-metadata authority keep
their existing neighboring oracle owners and passing comparisons. The
maintainer's SDK exclusion still covers SSE-enabled HTTP fallback without
callback provenance. No SDK code is changed and no anchored allowance is used.

The final audit accounts for the original review findings and the additional
atomic-read/retirement gaps. No known reachable violation remains within the
accepted in-scope cluster after these repairs. PR publication and CI on a pushed
head remain separate preparation steps.

### Atomic-family rubric outcomes and commands

| Requirement | Outcome |
| --- | --- |
| ORC-001 | Existing atomic-snapshot and cleanup authorities are named beside each law; no new optional-capability requirement or completion deadline. |
| ORC-002 | Authored revisions and independent array filter/sort/window selection judge compiled SQLite reads. Retirement is a temporal admission law. No production classifier computes expected results. |
| ORC-003 | Shared law/model, grammar, native production loop, host receivers and comparisons retain adjacent prose and distinct responsibilities. |
| ORC-004 | The two read seams reconstruct the torn result; pagination exposes retained stale keys; reset ABA distinguishes the epoch. Bounds are three groups of three rows, values based on −100…100, limits one/two, offsets zero/one and both directions/acquisition orders. Missing-premise histories fail reach. |
| ORC-005 | All three real receiving paths compare each publication and the post-reload cut before later delivery. The legacy certificates contain the required version/epoch facts on one captured target and claim. |
| ORC-006 | Version-only, epoch-only, retained-row and unfenced-continuation designs fail named comparisons. Setup, blocked calibrations and differing faulty-source diagnostics remain separate. |
| ORC-007 | Fixed seeds 5007/50071 and random campaigns retain identical four-run budgets and machinery. The captured retirement path replays directly as one passing check. |
| ORC-008 | The data model retains only complete authored revisions. Equal-version reset ABA distinguishes the epoch; the cleanup boundary distinguishes previously admitted from fresh reads. No production queue or recovery state is copied. |
| ORC-009 | Authored revisions are explicitly distinguished from cache generations and durable version counters. Cleanup, sync run, demand, publication and source-facing metadata retain their shared meanings. |
| ORC-010 | Unshrunk inventories preserve every original profile. Semantic differences precede reach/cleanup checks; resource diagnostics remain attached. No timeout receives kill credit. |
| ORC-011 | Native atomic reads and certified legacy reads satisfy the same independently authored relation while retaining different implementation choices. No unresolved shared semantic-fault hypothesis requires another reference model. |
| ORC-012 | This append-only record identifies original gaps, source hashes, review, receiving scope, failed setups, RED/GREEN, counterimplementations and limits. |
| ORC-013 | Ordinary commit versus equal-version reset rejects dropping either certificate field. Rotating window membership rejects retaining a discarded iteration. Cleanup while the final validation read is held rejects another old-run read. |
| ORC-014 | Node SQLite, Chromium OPFS and real Electron IPC supply the storage/host handoffs. Coordinator delivery remains a stated controlled premise. |
| ORC-015 | Each family has 24 fresh constructions. Builders force the named tuple; each generated trace must report its matching actual state. Both campaigns report five reaches per construction, with one missing-state control per construction. |
| ORC-016 | Shipped registrations use oracleProperty and the shared comparison. Unshrunk inventories are ordinary scratch diagnostics, not additional oracle owners or replacements for generated campaigns. |

The normal commands execute both active and retirement families:

```sh
pnpm --dir packages/db-sqlite-persistence-core exec vitest run --maxWorkers=1 \
  --coverage.enabled=false --typecheck.enabled=false \
  tests/atomic-subset-reload-node-oracle.test.ts
pnpm --dir packages/browser-db-sqlite-persistence exec vitest run --maxWorkers=1 \
  --config vitest.adapter-oracles.config.ts \
  e2e/atomic-subset-reload-oracle.browser.test.ts
pnpm --dir packages/electron-db-sqlite-persistence exec vitest run --maxWorkers=1 \
  --config vitest.e2e.config.ts \
  tests/atomic-subset-reload-oracle.electron.e2e.test.ts
```

### Final evidence reconciliation

The exact final-source cleanup-fence challenge uses a source-only scratch copy
with shared dependencies. Its baseline passes the real Electron retirement
construction at seed 50071, with 203 unrelated registrations skipped. Removing
only the retry-loop sync-run fence changes `persisted.ts` from
`a490b8d2913939ff64ebc735c68d8c8121177d20ecc29b76578de8c4b492ead9` to
`3206e4fb369c8e05398c3dfa59745f229a75bcf1e81137dcd5232466632e7a72`.
The same comparison then rejects a new `loadResumeSnapshot` entry at
`adapter admission after cleanup start`, under the atomic reload retirement law.
The shrunk failure is seed 50071, path `0:0:0:0:0`, on the notice/filtered/
metadata/peer-commit construction. Logs are
`prep-review-v74-fence-{baseline,mutant}.log` and
`prep-review-v74-source-hashes.txt`. The earlier v72 hardlink-copy failure
occurred before testing and receives no kill credit.

Changed-oracle lint passes (`prep-review-v71-oracle-lint.log`). The final focused
ordinary ESLint check passes with zero errors and one existing require-await
warning (`prep-review-v73-eslint.log`). Removing the obsolete todo also made its
Vitest `it` import unused; that import is removed. These closeout edits change
no production behavior, history, model, comparison or run budget.

The loss audit returned to the original review and simplifier output. All 14
source-order items remain accounted for: 11 fixed-now (S1, F1–F3, R1, R2,
R3a–R3c, R4 and R6) and three accepted existing choices (S2, S3 and the R5 SDK
exclusion). S1 moves an existing exact-endpoint check before the journal query;
its 50 checks pass. S2 retains the rotation representation. S3 retains the
replay payload rather than adding a projection for 13 serialized bytes. These
implementation choices introduce no public law.

The additional atomic-read and cleanup-retirement findings are repaired and
enforced, alongside the metadata, OPFS, recorder, raw subscription, settlement
and notice-order findings recorded above. M674 and M703 required further
investigation rather than allowances; their polling paths were replaced and
the replacement comparisons reject the distinct wrong designs. No anchored
allowance, deferred in-scope defect or unresolved law decision is used for
closeout. The raw mutation evidence remains an eight-key stable sample, not a
complete-package census.

The independent oracle reviewers supplied reproducible ownership, settlement,
publication and receiving-path counterexamples. Their proposed mechanisms were
checked separately from their findings. The unsuitable private-turn claim and
the stronger failure-after-admission proposal were rejected with distinguishing
evidence. The hire recommendation is positive for those oracle reviews; the
read-only simplifier supplied three concrete, low-priority implementation
choices. Interrupted or setup-failed review/test attempts supply no completed
review or semantic result.

Implementation and oracle repair are complete for the known in-scope cluster
within the recorded history, host and observation bounds. A review-ready pushed
head and CI verdict remain unproved until PR preparation and CI finish.

## Post-publication review: enforcement work reopened

The preceding completion statement describes the earlier evidence. External
review of `d142a69e9` and CI on `6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf`
exposed further gaps. The PR is not ready. All 58 original review items and
the incremental scope comment remain individually recorded in the working
audit. A scope suggestion does not override the maintainer's whole-cluster
assignment. No production repair follows this review until the complete
oracle-first gate and fresh independent oracle review finish.

The v86, v87, v88, v89 and v90 snapshots change only oracle definitions,
receiving drivers, test instruments, configuration and documentation. Their
manifests verify all 338 transferred production files unchanged. In particular,
`persisted.ts` remains SHA-256
`a490b8d2913939ff64ebc735c68d8c8121177d20ecc29b76578de8c4b492ead9`.
Setup errors, blocked clean-baseline calibrations and timeouts are reported
separately from semantic comparison failures.

| Law or instrument | Executed evidence before further production changes | Remaining gate |
| --- | --- | --- |
| Superseded source restart cannot terminalize current recovery | Controlled core and native Node/Chromium OPFS reject healthy-to-crashed changes before and after current rows apply. The current-hook failure control passes. | Complete final receiving accounting and fresh review. |
| Named absent-row metadata follows source session writes | Controlled and real SQLite/coordinator histories reject lost named metadata during journal and queued snapshot recovery. | Correlate the second peer's delivery cut; review the independent run-only metadata projection. |
| Atomic cursor reads obey ordinary subset selection | Native Node SQLite and Chromium OPFS reject incorrect cursor membership. Real Electron legacy cursor controls pass. | Final truthful atomic-versus-legacy receiving campaigns. |
| Source-prefix proof requires truthful durable membership evidence | The real SQLite delete/reinsert/raw-loss history rejects a proof that credits an obsolete deletion despite incompatible key evidence. | Composed receiving-path checks and final calibration after repair. |
| A compatible source token certifies the complete provider materialization | v90's generated before-restore and after-startup seed histories fail at `certified durable successor`; no/equal seed controls pass. Incompatible restore may select an authored full replacement. | Installed-SDK receiving evidence, fresh review, production repair and mutant. |
| Full Electric rows, recovery health and first-load settlement | Native controlled stream histories reject all three mismatches; installed SDK confirms first-load settlement. | Repair the SDK fixture's earlier bootstrap observation before crediting the other SDK paths. |
| Receiving comparison cuts and teardown retain evidence | v85 exposes teardown faults; v88 passes all 19 repaired receiver-harness checks. All five real PostgreSQL/Electric wrong-subject controls fail the old comparisons in v89 and pass the repaired comparisons in v90. | Normal receiving campaigns and final source review. |
| Electron process cleanup owns descendants through close | v87 rejects exit-before-stdio and premature timeout cleanup. v90 passes the repaired harness, including a real POSIX wrapper with a SQLite-owning descendant. | Final real Electron campaign. |
| Diagnostic and reach comparisons reject false greens | v86/v88 isolate copied errors, missing publication cuts, duplicate recording, wrong targets and missing reach; subsequent repaired checks pass their corresponding controls. | Finish DB replay grammar reconstruction and final replay checks. |

Authority review preserves two existing promises. Provider stream evidence may
fulfill Electric utilities before local persistence acceptance (#2265); no
stronger acceptance gate is adopted. D13 permits a held hydration seed to
differ from SQLite at restore. That public difference alone is not a defect;
the later certified durable materialization is the distinguishing observation.
Different transaction IDs at one identical complete source position remain
idempotent. Independent same-ID coordinator allocator support is not inferred
merely because a configuration executes.

Desktop CI also exposes an unresolved work-accounting distinction: its SQL
classifier calls two recovery certificates startup snapshots. The same history
has an unanswered durable commit followed by exact-ID reconciliation. The
existing no-unnecessary-reread law must be evaluated before changing either
the classifier or production; the two legacy atomicity certificates remain
required whenever that reload runs.

### December 1 receiving-gate continuation

The v101 and v102 snapshots still match all 338 production hashes captured for
this external-review round. This section records instrument progress before
any further production repair; it does not supersede the open readiness gate.
All six affected package typechecks and changed-oracle lint pass in v101.

The complete native absent-row metadata selection reports 243 semantic failures
at `metadata.row.get` and 93 passes. The passing cases include the controlled
model paths and contiguous peer deliveries. Every recorded queued-snapshot
premise includes the correlated notice version, authored snapshot version and
received version; the native records report 4/4/4 with the row absent. All 882
native execution records have empty cleanup diagnostics. The complete corrected
real Electron selection reports 63 semantic failures at that same comparison,
covering partial, full and on-demand paths in both roles. Its 110 execution
records have empty cleanup diagnostics, and all 220 legacy-certificate premise
records satisfy the same version relation. The earlier 20 Electron logical-ID
fixture failures are retained as setup failures, not reclassified as semantic
results. The corrected fixture uses the supported Collection-bound IPC adapter.
Logs are `prep-review-v101-metadata-native.log` and
`prep-review-metadata-v103-electron-full.log`. Full OPFS accounting remains open.

The two repaired ordinary persistence files pass all 101 tests on Node 24 and
on Node 22.23.5. The latter also passes ten Web Locks fixture checks and one
selected native SQLite atomic-reload receiving unit. The first native selector
matched no tests; only the corrected `notice: filtered reload crosses peer
commit after atomic` selection supplies receiving evidence. These results are
in `prep-review-v102-core-{ordinary-node24,ordinary-node22,locks-node22}.log`
and `prep-review-v102-core-atomic-node22-corrected.log`.

The earlier-prefix reconciliation fixture now retains an actual live-query
subscription through the real RPC wait. Its former preload-only consumer could
end before the default five-second query GC, so the v101 cleaned-up-query
failures are not product evidence. The retained-consumer native histories then
observe correct public source and durable rows but a live query without the
earlier peer row. Their original source-apply barrier does not establish that
the live query's later replay settled. That observation cut is under
investigation; it supplies no additional production RED yet. The independently
established four-host no-peer row-reread RED remains valid.

Native installed-SDK seed continuation still rejects a compatible successor
that certifies a seed-contaminated provider materialization, in both restore
timings; its no-seed control passes. The current OPFS seed controls stop before
the first SDK request. Full guarded-SDK OPFS execution likewise contains startup
timeouts, alongside separately recorded settled comparisons. Those startup
failures are receiving-instrument work, not evidence of a repaired product or
an oracle kill. Fresh independent oracle review and production repairs remain
gated on the receiving work described above.

The subsequent retained-query diagnostic identifies the missing observation
boundary. At the original source-only cut, the native query reports
`isLoadingSubset: true`, its existing source subscription reports
`loadingSubset`, and that subscription has an outstanding replay. Awaiting
that existing replay, without a new demand or recovery, produces `ready` and
the complete peer/source/warm result. Ten of eleven recorded original/later
pairs expose this distinction; the remaining pair had already settled. The
diagnostic's enclosing unit later timed out and is not a GREEN campaign.
These bounded observations show why the original query comparison was early.
The four-host comparison must be rerun at the actual replay-settlement cut.

### Independent review follow-up: December 1 instruments

The fresh raw-publication reviewer and SQLite reviewer independently rechecked
the final G01 and R12 repairs. Their bounded comparison/resource findings are
repaired: Convex passes 28/28, compiled Query passes 63/63 selected checks, and
Electron cleanup passes 16/16 ordinary instrument checks plus its five-history
real Electron control. The [exact-source evidence](2026-12-01-follower-review-instruments.md)
records the old-check failures, final source hashes, reach, omission controls,
authority and limits. These verdicts concern the instruments. Remaining
receiver repairs and their independent review still block production changes;
no whole-cluster or PR-readiness claim follows.

The [reconciliation receiving continuation](2026-12-01-reconciliation-receiving.md)
supersedes the earlier pending query-cut status: all eight fixed/fresh
earlier-prefix units pass across four hosts. It preserves the original
source/durable cut, awaits the query's actual existing replay for its separate
completed-result cut, and retains the final-source no-peer row-reread RED.
The independent reconciliation review found no new instrument blocker.

The frozen [Electric guard/reset instruments](2026-12-01-electric-receiving-instruments.md)
now pass their complete three-path controls and native/OPFS receiving checks,
with two independent final rechecks. Seven deliberately weakened instruments
are rejected by twenty-eight controls. Normal campaigns still expose the known
I08/O20/O21 product failures. Four O21 cause calibrations have failing clean
baselines and receive no kill credit. The later accepted causal outage law,
seed/prefix completion work and metadata recreation receiving work remain
separate gates before production changes.

The [follower receiving review](2026-12-01-follower-receiving-instruments.md)
preserves the original Node/Chromium I02 authority REDs, separate enumerated
receiving reach, exact source identities and the independent follow-up. Its
description now distinguishes two invoked callers from one entered held read.
The semantic histories and budgets are unchanged. A fresh-only coordinator-call
count idea remains conditional and unexecuted; no numerical transport rule or
allowance follows. Production GREEN and whole-cluster readiness remain open.

## Final oracle receiving review before production repairs

The unchanged-production rerun completes all three original metadata registrars.
All 331 full-trace repeatability units pass after preserving raw transaction
identifiers and comparing their identity relationships. The remaining 549
metadata semantic REDs and 277 blocked calibration baselines remain production
work. The [metadata record](2026-12-01-metadata-recreation.md) distinguishes
new full-host runs from earlier selected witnesses.

The accepted buffered-response health law now has sixteen constructed overlaps
in both campaigns on each of three receiving paths. All 57 repeatability units
pass; reused-Error outage retention remains RED at the actual U1 health event.
The [causal record](2026-12-01-electric-causal-outage-instruments.md) retains
original/reduced failures, response/receipt premises and raw clock evidence.

The [final seed/prefix review](2026-12-01-seed-prefix-receiving-safety.md) checks
the D17 public and durable applied row, preserves permitted seed merges and
independently judges finite public loss before a simultaneous proof-only
failure. All new public-row controls pass on all three paths. Native and OPFS
public-loss REDs retain their law through shrinking and direct replay; core
keeps independent omission-authority REDs and the deep proof histories.

Nine direct captured-path replays each execute one intended semantic RED. Final
receiving and replay manifests match all 171 tested inputs and all 338 baseline
production paths. Independent reviewers find no remaining instrument blocker
within their declared boundaries. The final parent static pass covers two
import-order-only changes and these appended records. Production GREEN,
baseline-blocked calibrations, production mutants, the changed-function gap
ratchet and whole-cluster readiness remain open. No production edit, new commit
or push has occurred in this review round.

## Initial production repairs after the receiving gate

The final v6 static gate passed before production edits: three affected package
typechecks, ordinary causal/seed/prefix controls, changed-file lint, focused
ESLint, registration checks, formatting and source integrity. The private
preproduction manifest records 174 instrument inputs and all 338 unchanged
production paths. Subsequent results compare candidate production separately.

The initial SQLite candidate passes all 240 core atomic-reload checks and all
36 core source-prefix checks. Selected Chromium cursor constructions pass
18 checks and actual Electron legacy cursor constructions pass 12. The later
guarded-slot candidate passes 52 core and 52 Chromium checks. Native follower
receiving passes 13 checks. These are bounded selections: the source-prefix
public-loss sibling still fails on its SDK receiving paths, and the full
Chromium follower campaign has not completed at this checkpoint.

The controlled follower selection exposed a previously masked oracle error:
it required healthy HealthNode slots to be undefined, although the public type
requires null. Only those two assertions changed. Independent source review
confirmed the existing authority and preserved the row, status, caller and
current-owner failure checks. The corrected controlled run and original-defect
mutant remain pending; the old null mismatch receives no production RED credit.

The independent metadata production-law review identified two missing rival
repair distinctions under the existing session laws: queued absent-row M
followed by a local or peer set/clear on the same or another key, and an equal
explicit set/clear followed by a later hydration seed. The new receiving
schedules reuse the existing session event model and source comparison. They
retain held source reads, completed source reads and separate durable metadata.
The isolated metadata worktree verifies unchanged production, even while the
initial unrelated production candidate runs in the original test checkout.

The first native overlap execution passes 203 units and fails 162. Queued
local same-key successors pass, while other-key and peer successors retain
the earlier local metadata. Equal peer effects on demand can lose authority
to a late seed; eager and local controls pass. All recorded body and cleanup
diagnostics are empty. These initial results still require explicit shared
notice-premise checks, real-host receiving and independent final review before
they can complete the metadata pre-edit gate. Earlier registration and grammar
setup failures execute no production comparison and receive no RED credit.

No metadata repair, new commit or push has occurred at this checkpoint. The
known in-scope cluster, changed-function gap ratchet and review readiness remain
open. No allowance or SDK repair is used.

### Follow-up: follower controlled GREEN

The pending v9 controlled run passes all 17 units. Reintroducing the original
unconditional terminal-report catch causes six normal authority comparison
failures, with two separately blocked calibration baselines and no null-slot
mismatch. The candidate is restored. The full selected Chromium follower
campaign also finishes with 13 passing units, matching the native selection.
The [follower record](2026-12-01-follower-receiving-instruments.md#initial-production-repair-and-original-defect-challenge)
contains reach, exact source/result identities and remaining obligations.


## December 7 independent M674 retirement verification

Historical M674 remains timeout-only. It is neither a comparison kill nor a
maintainer allowance. Its exact polling anchor is absent from the current
`waitForRemoteSubset`; commit `c90998a81` introduced the structural handoff.
The current pending diff does not restore the loop.

Fresh independent execution on the current sources passes all four normal
fixed/random campaign units in 49.439 seconds. Fixed seed 21393 and random seed
2001447534 each reach all fourteen states, with five constructed and four
generated reaches per state. Two in-memory omission mutants independently
fail all four normal units at the finite comparison `original callers wait
through overlapping rotations: a`: expected pending, received rejected.
One omits obsolete-rejection handoff; the other omits current-owner settlement.
Four repeatability checks pass per mutant. Fourteen blocked calibration
baselines per mutant receive no kill credit. No production source was written.

This confirms the replacement's current-reacquisition and applied-settlement
law under #2139/#2128: the original caller stays pending while superseding R2
is held, then receives its current row or exact current error. It adds no
wall-clock deadline. Exact reports, mutation markers, commands and source
integrity are retained in `/private/tmp/m674-retirement-results/m674-retirement-review/`.
The writer-lock disposal defect and whole-cluster gate remain separate and open.
