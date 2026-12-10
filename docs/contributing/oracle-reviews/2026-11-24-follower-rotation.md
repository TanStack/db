# Follower cache rotation and persistence composition

Oracle-only review baseline `371e40d48739607cb4d2d53c898e80a1df00b5ae`,
including #2298. The unchanged `persisted.ts` SHA-256 is
`96d8ed9ff3ef38e9c8862ff576e8bc16c8977daef492778e1a102eaddd542f04`.
The production overlays were parked before the unchanged-production oracle
gate. Intermediate candidates are identified separately from the composed
repair below.
[Survey assignment](https://gist.github.com/KyleAMathews/75bbadfbc449d798c9f0b9691a540406#file-misfits-survey-session-prompts-2026-10-30-md) ·
[#2139](https://github.com/TanStack/db/issues/2139) ·
[#2298](https://github.com/TanStack/db/pull/2298) ·
[October 30 publication decision](2026-10-30-raw-collection-publication-decision.md)

## Unchanged-production oracle gate

| Boundary | History and deciding comparison | RED or neighboring control |
| --- | --- | --- |
| Follower cache generation and applied receipt | The core properties vary the state of every retained demand, old and current notice order, cancellation or failure, supersession, and the transport that holds an original caller. Separate wrappers hold actual Collection application and admit demand before source restart returns. | The selected parent report failed 64 of 121 follower tests. Previously isolated REDs distinguish retirement of still-pending transport, stale success and failure, both original caller waits, deferred application, and a fresh-route request already in flight. Native Node and Chromium reject duplicate current-owner acquisitions, early subscription/query settlement with no applied row, and a late retired success clearing a retained failure. |
| Raw replay publication and SIB002 | The independent transaction fold compares direct reads and the raw subscription at the applied truncate, the applied partial write while replay is held, and after replay succeeds or rejects. A real QueryClient and the SQLite wrapper receive the same law through their applied receipts. | The bare, persisted, and Query raw comparisons each reject the parent in 12 of their 24 tests. The Query file's 24 compiled cases remain green. Separate native Node and OPFS follower receivers judge the SIB002 order over real transport and applied receipts. |
| Raw lifecycle replay and restart | Shared lifecycle grammar still decides attempt ownership, subscription status, caller outcome, and exact error identity. The raw fold follows each applied source transaction. The observation includes ordered selection during callback reentry, late obsolete source work, and active optimism. | Both generated seeds of the replay owner reject the parent at its raw transaction comparison. A nine-file targeted run had 156 failing and 529 passing tests. Its failed lifecycle suite reach tally is secondary to the named semantic failures. |
| Electric resume after peer deletion (#2267) | The authored source log updates then deletes a row. The Node grammar varies the elected role, key and delivery partition, including a surviving row with a later peer value. The model requires an identical endpoint in the applied peer history with a deletion of the same key at or after it. It contrasts separate and coalesced proof with a mismatched endpoint, a replacement handle, a local deletion at the same cursor, a pruned journal, and a genuinely unknown key in an otherwise covered callback. The receiving witness verifies the actual partial SDK response and the exact peer-applied update endpoint over PostgreSQL, Chromium and OPFS. | The Node selection failed 9 of 31 tests at the resumed stream health comparison. The insufficient-evidence constructions pass with a reset. Chromium reaches the same peer endpoint and earlier applied delete, then rejects the stopped stream with otherwise correct public and durable rows. Releasing the update before deletion passed, including a later write applied through only the lagging SDK stream. |
| Earlier Electric recovery (#2281, #2283, #2298) and final-catch-up reach (#2329) | Preserve the literal histories and the 80-run fixed and random campaigns on the existing structural endings, including reset-abandoned recovery first delivered during final catch-up. | A new unchanged-production control run passed all 16 selected tests. It reached #2329's final-catch-up recovery in 17 fixed and 19 random histories. Thirty-one live Chromium prefix and leader-close tests passed on the unchanged checkout. |
| Peer metadata (#2272, #2317) | Two real coordinators use one native SQLite database. The session model compares source-facing metadata, both replicas, and durable state. A real partial update sends only `id` and `v`. For a gap, the receiver loses the first notice and then gets a second real commit. A receiver-side client seed distinguishes an authored replay from storage reload. | The expanded selection failed 6 of 28 tests at the source-facing metadata read. SQLite produced both transaction IDs in order, but the coordinator returned no deltas. The receiving source therefore retained seed metadata on the missed key. The direct partial controls passed. The #2317 literal witness passes with #2303 and fails at the source metadata read when that change is reverted. |
| Normal leader close (#2085) | Real Electric/OPFS exercises a follower write durable before the leader closes and still awaiting its RPC reply. It tests the original receipt, takeover, and a later source write. | Both the reduced history and the seven-Collection history passed on the parent. The composed history opens seven real Electric streams per tab over the shared OPFS database and checks the mounted eager and on-demand queries after takeover. |
| Permanent lag (#2209) | A lagging writer publishes an older value and closes permanently. | The first gate carried this as an expected failure while the ordering policy was open. The November 25 decision and repaired witness are recorded in the [#2209 investigation](issue-2209-investigation.md). |

The production comparison used the ordinary Vitest suites and
`pnpm gap-report`. The Node #2267 selection used
`tests/multi-tab-electric-oracle.test.ts -t browser.electric-resumed-partial-after-peer-delete`.
The live receiver used `playwright test --config playwright.opfs-electric.config.ts
electric-source-prefix-witness.opfs.spec.ts -g "a persisted Electric resume catches up"`
against real PostgreSQL and Electric. The checks cover a legal same-handle
partial update already superseded by a peer. The published resume guard
continues to govern genuinely unknown rows and histories with insufficient
source evidence.

### Source evidence at the decision cut

Offsets are opaque provider positions within a shape handle. A peer row
deletion alone cannot determine whether an incoming patch precedes it. The
fixture supplies the dependency between the initial certified snapshot, an
applied peer update at the same endpoint as the lagging callback, and the
later applied peer deletion. The ordering comes from that applied source
history. It does not come from sorting offset strings or comparing SQLite row
versions across streams. In the split history, progress in the SDK advances
through the old update while the durable cursor stays at the peer deletion.
A later change delivered only to that stream must still apply. In the
unmatched history, the peer's single transaction ends at deletion and
supplies no matching update endpoint or txid. The genuinely unknown key, the exact-endpoint callback with an additional
unknown key, the replacement handle, the local deletion and pruned journal
are safety controls.
In the surviving-row history a covered stale batch cannot replace the newer
peer value. Reopening a third tab after the lagging stream advances also
checks whether the newer durable cursor still qualifies for resume.

Unchanged-parent Arca runs: `p3-reviewed-electric-node.log`,
`p3-reviewed-electric-opfs.log`, `p3-reviewed-metadata.log`,
`p3-native-preedit-node.log`, `p3-native-preedit-opfs.log`, and
`p3-seven-electric2.log`. The earlier two
Chromium failures in `p3-proof-opfs.log` were setup failures: B's initial
empty resume raced A's first update. The receiving witness now completes B's
initial resume before authoring the update. At the real gap, the SQLite
adapter's response contains both transaction IDs and the coordinator
response reports no deltas. The model judges the user's source read using
the identities of the authored writes, without branching on that response.

## Independent review

The three independent reviewers examined the unchanged-source evidence and
the oracle-only worktree. Their findings and current evidence are:

- The original native follower RED stopped at duplicate requests before later
  cases ran. Separate databases now carry each schedule through its own
  remote outcomes, and the raw subscriber fold is recorded beside each applied
  receipt. The named Node and Chromium replay reached actual remote delivery
  and the retained-rejection control. Duplicate acquisitions prevented the
  parent from reaching several later applied-receipt comparisons. The
  latest Node run rejected the original crossing load's early fulfillment
  while elected-owner delivery was held. The new public subscription and
  compiled demand routes both settle before the applied row on the parent.
  The exact pending rotated receipt and later successful restore are blocked
  by the unchanged source failing to apply the row. An unrotated native
  control exercises the same real pending receipt and release on both hosts.
  Two additional histories deliver a retired result after an actual retained
  rejection. The parent clears the retained failure on a late fulfillment and
  changes the ordered failure reasons on a late rejection.
- The raw replay law now agrees across the decision, architecture and glossary.
  The SQLite driver captures the tagged core applied receipt itself. The
  bare driver captures synchronous receipts before yielding. Both check keyed
  rows. The Query driver checks keyed
  entries and callback rows. The controlled replay verdict checks the original
  consumer promise for a batched retirement and its successful neighbor;
  both cases passed on the parent. The mixed Query driver mounts both active
  consumers on one source and reuses the original independent graph model.
  The parent run failed 22 of 73 tests in that file. The raw-only and mixed
  properties account for those failures, and the compiled-only property
  and its calibration passed.
- After the review, the maintainer approved #2267 catch-up without a full
  snapshot when applied peer history proves supersession. The model requires
  independently authored provider positions and a later same-key deletion.
  The checks distinguish an exact covered endpoint from a coalesced peer
  delivery missing the lagging batch's endpoint. They also distinguish keeping
  the stream from starting a replacement, losing txid evidence, or rewinding
  the durable cursor. The Chromium control applies a later PostgreSQL write
  through B while A's HTTP reply is held.
- The #2272 native witness correlates a real peer notice, elects each node in
  turn, and compares both tabs and durable metadata with the shared session
  model. New partial and dropped-notice constructions cross both native
  coordinator roles. The partial callback arrives on the wire and retains the
  omitted field. A gap now exposes loss of available replay details at the
  coordinator reply and stale source-facing metadata at the receiver.

## Repair verification

- **Electric #2267.** The production journal records each applied opaque
  predecessor. A consistent read verifies the current source prefix and
  same-key deletion, then Electric consumes the already-applied batch and
  acknowledges its txids. The durable cursor does not move backward. The
  scope is eager, untagged, complete SDK callbacks with retained journal
  evidence. The SDK position is captured at delivery, and the tag state is
  evaluated at commit. The neighboring tagged-resume test rejected an
  intermediate candidate that evaluated both at delivery.
  A row-only skip and an unproven skip each failed the shared comparison
  (`p3-electric-mutant-row-only.log`, `p3-electric-mutant-always-skip.log`).
  The original six-step #2267 history was restored as a fixed input during
  final verification. It requires B's resume from `h1/0_0` and the stale
  partial delivery. The parent has the right rows but stops B's source at
  final delivery. The repaired run stays healthy on the same active stream.
  A mutant that silently unsubscribes after the skip has the right rows,
  health and stream count, but fails the active-stream comparison.
- **Peer metadata.** The coordinator forwards the bounded replay payload.
  The receiver skips journal entries at or before its startup row version
  and applies the named current-run entries. The generated native oracle
  requires the actual SQLite journal and the delivered response to include
  both the cached write and a current-run endpoint. It compares the shared
  session model's metadata after the first affected action. Replaying every
  entry replaces a held seed with `{"cached":true}` after an unrelated
  source commit. Dropping the whole mixed journal leaves the seed after a
  current peer write to that row. Both fail at `metadata.row.get`. The
  same-key case also fails there on the unchanged parent. The fixed and
  random constructed campaigns each reach both elected roles five times
  for each startup case. The recorder accepts journal evidence after application
  and still rejects a missing read for a response without that evidence.
  The dropped-journal mutant fails the real two-coordinator oracle at
  `metadata.row.get`. The adjacent routing oracle checks the reply an adapter
  sends when it supplies only a key summary. The corrected reply includes
  `deltas` only when supplied.
- **Follower handoff.** The next generated property proved two additional
  failures on the intermediate follower implementation. A fresh-route
  demand's late fulfillment clears another demand's failure after release.
  An obsolete RPC rejection can settle a retained original caller while
  the source restart is held. The old-RPC-fulfillment control separates
  that handoff from normal stale success. The production route now tracks
  the replacement acquisition core starts on a rotation truncate, so
  public-demand and direct-demand ownership share the recovery boundary.
- **Raw publication.** The October 30 decision applies to restart's first
  source transaction too. The receiving oracle checks that transaction's
  diff while acquisition remains held, then checks settlement emits no
  duplicate. A successful unfiltered restart can reconcile an empty
  baseline. Releasing a narrower demand supplies no evidence to remove an
  unrelated row.

| Candidate check on Arca | Result |
| --- | --- |
| Persisted runtime and native metadata session | 1,374 passed, one existing todo, including the mixed-startup-journal histories and recorder checks (`p3-final-composed-core.log`). A preceding run of the 13 adjacent files passed 867 tests. |
| Collection replay, publication and lifecycle, and the actual Query receiver | 689 core and 73 Query tests passed (`p3-final-raw-db.log`, `p3-final-raw-query.log`). |
| Native follower rotation | 10 Node and 10 Chromium OPFS tests passed, including SIB002 and the determinism checks (`p3-native-final-green-node.log`, `p3-native-isolated-opfs.log`). Every declared checkpoint was reached in each of the five histories per fixed and random constructed campaign and each of the four histories per fixed and random generated campaign. The earlier Chromium run passed nine tests and stopped once during OPFS worker/page startup before its semantic comparison. The rerun gave each independent history its own context while its three tabs shared the same origin and OPFS database. |
| Controlled Electric and live receiving | The complete controlled run passed 345 tests with the existing #2209 expected failure (`p3-final-electric-complete.log`), including the restored literal replay. Another 364 adjacent Electric tests passed (`p3-electric-adjacent2.log`). Both PostgreSQL/Electric/Chromium resume cases passed (`p3-electric-final-opfs.log`). The seven-Collection takeover also passed on the repair candidate and on the parent. |
| Browser coordinator routing and native Node follower | 80 tests passed on the composed repair, including the key-summary wire control (`p3-final-composed-node.log`). |
| Static validation | Changed-file lint, oracle registration and affected-package type checks passed. |

The final follower health mutant failed at the checkpoint where a retired
fresh-demand fulfillment would clear a different retained demand's error.
The composed repair also passed the fixed-seed campaign, SIB002, and its
determinism check in Chromium (`p3-final-composed-opfs.log`).
The Electric surviving-row mutant kept the durable cursor but overwrote the
newer surviving row. The comparison rejected it at the same covered-callback
checkpoint that checks for stream continuation and cursor preservation.

## Laws and enforcement

- A fresh follower cache earns authority as soon as every retained demand's
  current elected-owner acquisition succeeds. Hold notices until that cut,
  then process them normally. Distinct retained scopes can publish in
  separate transactions, each with its own applied receipt.
- Release and abort end a demand's recovery obligation. Its physical request
  can remain pending through recovery. A superseding rotation retires the
  previous acquisition even when the caller retains the same demand. The
  caller follows the fresh result independently of that earlier transport.
- Retained acquisition failure preserves quarantine and reports remote
  health. Caller ownership and its signal determine retirement for every
  rejection value and name. Only a current result can set or clear health.
- A crossing load fulfills after the establishing rows become visible.
  SQLite writes, native RPC receipt, delivery to the wrapper, Collection
  acceptance and Collection application provide distinct observations.
- A raw subscriber sees each applied source change, including a truncate
  or partial replacement during replay. The compiled live query keeps
  its separate completeness barrier.

The existing laws cover these cases. The reference model predicts trust from
the current generation and the still-retained demand identities. It predicts
health from applicable outcomes. Removing either identity admits an obsolete
result, and counting physical promises holds recovery after release.
The native receiver selects applied cuts with opaque source revision tokens
and independently compares public values. The old SIB002 timer cut could
mistake native receipt for wrapper delivery. A held delivery and the real
Collection receipt distinguish them. [Applied settlement](../../../packages/db/src/query/live/ARCHITECTURE.md#source-cancellation-and-applied-settlement) ·
[Glossary](../glossary.md) ·
[Remote health](https://github.com/TanStack/db/issues/2168)

## Earlier candidate probes

| Item | Executed evidence |
| --- | --- |
| [#2139](https://github.com/TanStack/db/issues/2139) | Forty-five historical histories failed on current main when restored as ordinary assertions. The extended owner then reported 20 failures out of 1,241 tests through the gap runner. Native Node and Chromium reached duplicate fresh-owner requests on the parent. |
| Frozen v2 | Verified the frozen patch and ported it before comparison. It passed generation-notice and crossing-reply cohorts. The held obsolete-transport history still failed in core, Node and Chromium. |
| SIB002 and raw replay | The later follower candidate passed the native SIB002 replay with the accepted raw-publication overlay. All eight raw replay probes failed at the raw subscriber fold with follower repair alone and passed with the overlay. |
| Demand admitted before source restart finishes | Seed 21394 held the source restart after binding the fresh cache, then sent a new demand to its elected owner. The candidate treated that demand as a missed reacquisition. The native Node and Chromium probes also rejected the extra acquisition. The repair uses the existing request for demand admitted on the fresh route. |
| Deferred application | Seed 21394 found a crossing load fulfilled while a persisting optimistic transaction held the original Collection receipt. Node reproduced the same early fulfillment with native transport. The repair keeps acceptance inside the apply mutex and waits for its peer receipt outside it. |
| Retained loads across supersession | Seed 21393 left the original caller pending even after its second elected owner applied version 4. Separate histories hold the initial owner request or the first rotated request. The repair hands off the wait when the new follower acquisition for that demand starts. |
| Superseding follower | Seed 21393 found that a late reply still changed current health on the later candidate. The history keeps the same demands, changes SQLite generation, establishes the second generation's outcome and then delivers the first result. Separate reverted guards distinguish stale success and stale failure. |
| [#2298](https://github.com/TanStack/db/pull/2298), [#2281](https://github.com/TanStack/db/issues/2281), [#2283](https://github.com/TanStack/db/issues/2283) | Eight checked-in Electric replays passed on main and eleven selected neighboring Electric tests passed with the earlier follower repair. The final receiver covers the live #2267 resume schedule. A real SDK 409 and broader multi-tab recovery remain outside that witness. |
| [#2317](https://github.com/TanStack/db/issues/2317), [#2272](https://github.com/TanStack/db/issues/2272) | An earlier candidate checked one metadata notice. The final native session oracle exercises two real coordinators, both leadership roles, partial updates and missed-notice recovery. The new #2272 session witness runs on Node SQLite. |
| [#2329](https://github.com/TanStack/db/issues/2329), [#2085](https://github.com/TanStack/db/issues/2085) | The final-catch-up control and the normal seven-Collection close witness pass on the unchanged parent. |
| [#2209](https://github.com/TanStack/db/issues/2209), [#2267](https://github.com/TanStack/db/issues/2267) | Global source ordering remains a separate policy. The maintainer approved the proven-supersession exception for #2267. Automatic retry after a retained failure and new demand after a superseding leader rotation remain distinct policy questions. |

The retained histories previously in `persisted-known-defects.test.ts` now
run as ordinary oracle assertions in their shared lanes. The two focused
notice regressions moved to `persisted-follower-notice-regressions.test.ts`.

## Replay and reach

The core gap runner used `seed 2139` and the following selection. The
scratch config includes only `tests/persisted-oracle.test.ts` in jsdom,
with coverage and embedded typechecking disabled. The first sample used
`--sample 24`. Each later selected run named its mutants with `--only`.

```sh
pnpm gap-report --package packages/db-sqlite-persistence-core \
  --source src/persisted.ts --config vitest.follower-explore.scratch.config.ts \
  --seed 2139 --contexts 2 --pool threads --test-timeout 60000
```

The fixed and random campaigns each reached the fresh notice and crossing
reply states in 12 generated histories, error classification in six, and
retirement, follower supersession, deferred application and fresh-route
admission before source restart in four each. Constructed campaigns and
literal replays run through the same observations. The native campaign applies four generated histories
per seed and host to real SQLite, Web Locks and BroadcastChannel. It checks
arrival of both fresh notices, held native-to-wrapper delivery, retained
application, release and abort while transport is pending, and late results.
An additional history holds source restart until the crossing demand reaches
the fresh owner, then checks for one acquisition and an applied row at
fulfillment.

The optimistic-hold history observes the original receipts for authored
revisions and records the Collection base row at the crossing load’s actual
fulfillment. It leaves asynchronous subscriber callback attribution to a
separate trace design.

For the literal SIB002 replay use the two registered native test files with
the filter `retained a after native result delivery`. The receiving runner
used Chrome 156 on Linux, with its OPFS fixture and an isolated Vite port.

```sh
pnpm gap-report --package packages/browser-db-sqlite-persistence \
  --source src/browser-persistence.ts --config vitest.follower-native.scratch.config.ts \
  --seed 2139 --sample 1 --contexts 1 --pool forks --test-timeout 180000
```

The broad core sample exposed an old-read mutant that let original callers
complete early and an obsolete success that cleared a retained error.
The ratchet added the caller's row at fulfillment and the failure-then-late-
success history. It rejected those mutants along with early notice processing,
waiting for retired transport, ignoring a retained `AbortError`, and
settling on the obsolete reply. Separate authored reversions remove each
superseding-generation health check, skip the peer receipt wait, keep a
caller waiting on a superseded owner, and treat demand admitted on the
fresh route as a failed reacquisition.

## Earlier candidate verification

The core gap run `38c2b8842d78` passed 1,286 tests with one skipped, and
11 of 12 selected mutants failed on reproducible oracle routes. Both
packages passed typechecking and changed-file lint. Five neighboring
receipt, hydration, startup and persistence files passed all 189 tests.

The composed native run `927763bdf25a` passed 10 tests on Node and 10 on
Chromium OPFS, with zero nondeterministic results in its repeat. Each host
reached all nine declared states in four fixed-seed and four random-seed
generated histories. SIB002, the deferred receipt, and the held restart
passed. The eight raw replay probes passed on the same overlay. The final follower
source on plain main still failed all eight at the raw subscriber fold.

## Remaining evidence

The sampled operator `persisted.ts:M2972` changes `&&` to `||` in the
notice scheduling guard. The exact mutant schedules two extra flushes in
the controlled two-claim-read history, compared with zero on the original.
Both executions pass the public row and settlement checks. The inner
flush gate still holds the notices. The November 25 maintainer decision
judges public data and errors. The extra private mutex turns remain a
diagnostic observation from this probe.

The broad sample covers other functions in `persisted.ts`, including
startup, metadata, and source progress. Its surviving gaps remain with those
owners. The native sample also contains one unreached schema-policy mutation.
These samples give no exhaustive mutation, arbitrary demand count, scheduling,
host, or Electric-provider claim. See [the coverage map](../oracle-coverage.md).

The November 25 decision on #2209 supersedes the earlier expected-failure
disposition for automatic eager Browser startup on one certified shape
handle. The separate investigation records its generated histories, receiving
witnesses and production evidence. Automatic retry after a retained follower
failure and new demand after a superseding leader rotation remain separate
contract questions. The live Electric receiver covers the held partial
response, peer deletion and continued stream. A real SDK 409 remains outside
that witness. [Issue #2209 investigation](issue-2209-investigation.md)
The #2272 metadata receiving witness uses real Browser coordinators in Node.
Electron IPC and browser OPFS metadata recovery remain outside that witness.

## Combined-source closeout, November 25

The Arca run checked 75 changed and new files against the local worktree's
SHA-256 manifest before running the combined patch on `371e40d48`. Arca
uses local tarballs for `@tanstack/oracles` and the oracle lint plugin at the
pinned revision `6d05f05`. Its dependency overrides and lockfile edits are
local installation changes.

| Survey item | Closeout evidence |
| --- | --- |
| #2139 and SIB002 | The controlled model and native Node and Chromium receivers compare retained outcomes, raw publication, and the row visible at crossing-load settlement. The combined run passed the original 80 Browser routing/Node cases and ten follower OPFS cases. A new history proves that retiring the last failed demand must unblock a different retained demand's peer write. A neighboring history leaves a failed demand retained and keeps quarantine. A second history holds index setup after the fresh claim binds. An obsolete native rejection reached that cut and incorrectly rejected the original caller. Both hosts also recorded the incorrect final caller settlement. |
| Raw publication | 697 Collection and replay tests passed, together with the 73 real QueryClient raw, compiled and mixed checks. The primary model compares keyed rows at truncate, at partial application, and at replay settlement. |
| #2272 and #2317 | The final 17-file persistence run passed 2,266 tests with one existing todo. Its native metadata oracle compares real notices, dropped-notice repair, source-facing row metadata and SQLite. #2317 remains a neighboring regression of the merged #2303 behavior. |
| #2209 and #2267 | The existing overlap, writer-lock and invalid-update comparisons passed their scoped runs. The combined review added native read-failure and delayed-notice schedules. Before their repair, the former left a stopped tab on the old rows after a peer gap and the latter restored a deleted row to an otherwise current Collection. The old real #2267 receiver observed extra commits or requests as its settling signal. Its new comparison waits for public acknowledgement and retains its data, health and full-snapshot checks. |
| #2329 | The full random Browser run found a reset-abandoned page that reanchored without reporting its error. The literal history from seed 1686992907 now runs through the generated campaign's shared model and comparison. |
| #2085, #2281, #2283 and #2298 | The seven-Collection normal leader close passes in real Chromium. The literal shared-cache histories and the independent OPFS startup recovery matrix remain neighboring controls. #2298 is in the baseline. |

The two new follower histories preserve the existing law. The model uses
the authored acquisition outcomes and the currently retained demands to
decide when peer evidence can apply. The secondary health frame still
records its remote failure until a successful remote request clears it.
Releasing a demand after failure authorizes no retry by itself.

The two Electric read and notice histories also preserve existing laws.
The failed completing read must leave the last good rows and reject a
pending acknowledgement with its own cause. The later peer write is
independent of the stopped stream. An older notice may advance a tab
that has not yet restored the head, but it cannot rewind a published
head. The oracle uses a transient row inserted in the older prefix and
deleted in the newer one to distinguish that rewind from an ordinary
value update, which persistence can already resolve from SQLite.

The same active-provider law governs HTTP callbacks that finish after
overlap retires their stream. A controlled SDK driver invokes the real
configured fetch and error-handler entry points. It holds an actual
aborted signal until four new requests have failed. The original
implementation let a late HTTP 200 erase those attempts, let a late 503
report the outage early, and let a retired error handler stop the current
source. All three fixed histories failed at their distinct public
comparisons before the provider check was changed. The generated
constructions vary the fifth response's status so the check identifies
its cause. Real SDK cancellation transport itself is outside this fault
injection.

The final controlled Browser run passed all 534 tests, including the
reset replay and the 20 retired-callback checks. The Electric adapter
selection passed all 111 tests. The live Chromium run passed all 41 tests
in `electric-source-prefix-witness.opfs.spec.ts` and
`electric-leader-close.opfs.spec.ts` against PostgreSQL and Electric.
That run includes the 30 startup controls, both leader-close histories,
and the nine #2209/#2267 receiving histories. Changed-file lint,
registration exception counts, and the Browser, SQLite core, and
Electric type checks passed.

The additional pre-repair comparisons are recorded on Arca in
`p3-composition-closeout/late-release-*-red2.log`,
`p3-composition-closeout/fresh-index-red.log`,
`p3-composition-closeout/native-index-*-red.log`,
`p3-composition-closeout/recovery-notices-red2.log`, and
`p3-composition-final/old-fetch-fixed-red.log`. The fixed reset-abandoned
input came from the full random Browser run against the initial combined
candidate. The GREEN campaigns run these same comparisons through
`persisted-oracle.test.ts`, both native follower rotation oracle files,
and `multi-tab-electric-oracle.test.ts`.

On each native follower host, each late-retirement and held-index checkpoint
was reached in five constructed and four generated histories per seed
campaign. The failed-read and delayed-notice constructions each reached
their checkpoint five times per seed campaign, plus five times each in
the ten unconstrained histories across the two campaigns. Each of the
three retired Electric outcomes was reached five times in its constructed
campaign under each seed. The unconstrained histories reached all three
outcomes across the two seeds.

The in-memory production transforms under `p3-composition-final/mutant-*.log`
all reached the law comparison:

| Hostile change | Rejected observation |
| --- | --- |
| Keep a retired failed demand in quarantine | The still-retained demand misses its new owner row. |
| Deliver the old RPC rejection when the replacement claims storage | The original caller rejects while the current acquisition is pending. |
| Leave the failed Electric page's reservation open | The later peer gap leaves the Collection on the old rows. |
| Silently retire the reset-abandoned reservation | At catch-up step 29 the source has no error even though the page was abandoned. |
| Restore the atomic snapshot without its notice position | A delayed notice resurrects a transient row after the restored head. |
| Count retired HTTP responses | The old 200 hides the current fifth failure, and the old 503 reports failure early with the wrong cause. |
| Accept a retired async error-handler rejection | The retired handler's error appears on the current Collection. |

## Compatibility with current main

The same patch applied without conflicts in an isolated Arca checkout
at `55e8692a78c6ef4b6b58dff05c1e8cd2d5d7d260`. The #2477 Effect callback
remains after the current replay attempt is established and before the
adapter reacquires its demand. The 2,162 Effect and ordered-source tests
passed, including `ordered-work.joined-replay-refill`. The replay selection
passed 697 tests and the receiving QueryClient passed 73. The persistence
selection passed 1,395 tests with one existing todo. Native Node routing and
follower tests passed 55 cases. The selected controlled Electric cases
passed 80 and the live #2209/#2267 Chromium receiver passed nine.
The full upstream Chromium follower run passed nine cases and timed out
opening a page in the fixed-seed construction before its comparison. A
serial replay of that exact construction passed and reached the late-demand
retirement and held-index checkpoints in all five histories
(`upstream-follower-opfs-solo.log`).

The package preview service did not serve the upstream tarballs on Arca.
Both packages were built from `b3dbde008a0ed74dd2084e37e7f208d6016fa164`.
The runner tarball matches the upstream lockfile's SHA-512 digest. The lint
plugin was rebuilt from that same source revision. The local overrides and
lockfile edits belong to the isolated validation checkout. The DB and
SQLite/Electric packages built successfully. Changed-file lint, registration
exception counts, and the Browser, Query, SQLite core, and Electric type
checks passed. DB's full type check passed with
`--rootDir .` at the repository root, which includes its existing shared
Vite helper import outside `packages/db`.

## Shipped size

The final `pnpm size:compare --packages
db,electric-db-collection,db-sqlite-persistence-core,browser-db-sqlite-persistence`
run measured the working tree against `371e40d48` (`size-final.log`). Deltas
are bytes. Package bundles externalize dependencies. The `app` scenario
uses a Query Collection, a filtered live query and React.

| Bundle | Gzip | Brotli |
| --- | ---: | ---: |
| `app` | −133 | −89 |
| `db` | −58 | −145 |
| `electric-db-collection` | +1,101 | +1,049 |
| `db-sqlite-persistence-core` | +2,115 | +1,690 |
| `browser-db-sqlite-persistence` | +15 | +13 |
| Four measured packages | +3,173 | +2,607 |

Removing the raw subscriber's private buffering reduced the common app.
Persistence adds retained-demand handoff and applied-receipt tracking,
metadata replay, and a source-prefix comparison. It reuses the existing
apply mutex, receipt sequence, and bounded applied journal. Electric captures
callback positions and serializes delivery around the asynchronous proof.
The proof covers the whole callback, including a surviving row with a newer
peer value.

### Earlier candidate measurement

`pnpm size:compare --base 371e40d48739607cb4d2d53c898e80a1df00b5ae
--packages db-sqlite-persistence-core --files --no-scenarios` measured
+819 bytes gzip (+1.7%) and +683 bytes Brotli for the package. The change adds
the reacquisition lifecycle, retirement and supersession waits, and the peer
receipt wait. Reusing the existing apply mutex, receipt sequence, and applied receipts
avoids a separate receipt queue. The previously declined optional follower
refactor was kept out of the patch. Removing the extra reacquisition
condition when the fresh route already owns the crossing demand recovered
14 bytes gzip and 28 bytes Brotli from the preceding candidate. The
measurement covers the package bundle with external dependencies.
