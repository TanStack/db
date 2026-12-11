# Live-query replay, preload and includes convergence

Baseline `371e40d48739607cb4d2d53c898e80a1df00b5ae`. The survey assigned #2294, #2310 and #2315. Its November 2 addendum added #2326 as a separate publication witness. The intake ledger records issue states, source revisions and related PRs. [Survey handoff](https://gist.github.com/KyleAMathews/75bbadfbc449d798c9f0b9691a540406#file-misfits-survey-session-prompts-2026-10-30-md)

## Findings

| Witness | Historical observation | Current observation and disposition |
| --- | --- | --- |
| [#2294](https://github.com/TanStack/db/issues/2294) | The exact release history exposed row 3 while a failed include retained the previous empty result. | The same literal history holds the prior window on main. The second release history, with a pending replacement after the join replay settles, also passes the shared comparison. Both remain in the primary oracle. |
| [#2310](https://github.com/TanStack/db/issues/2310) | The direct subscriber lost a restored equal row across cleanup and restart. | The lifecycle publication suite passes, including the maintained restart witness from #2313. The independent raw-publication repair on `79eec745f` is reference evidence. This change concerns live-query convergence. |
| [#2315](https://github.com/TanStack/db/issues/2315) | Both saved histories reported failure identity mismatches. | Both current moves reject with the exact Error from the subscription that finishes its replay with a failure. The earlier Error belongs to a subscription with outstanding work. The current oracle now selects the expected Error from the deciding subscription before inspecting the move receipt. |
| [#2326](https://github.com/TanStack/db/issues/2326) | An established ordered query publishes the next page while its lazy include is pending. | Confirmed through core and actual Query. The admitted window's new lazy demand joins the existing ordered publication hold. Failed moves preserve the previous graph and reject with the injected Error. |
| Archived marker-first preload | The previous experiment recorded a ready but empty first window after overlapping root work and retry. | The original quiet read converges. The strengthened oracle observes an empty first-ready callback when the keyed response applies before the retry. The opposite order is a passing control. |

## Model

Initial-query readiness requires settled coverage of each reachable demand. An established ordered move holds its prior graph until its required work succeeds. A replay failure is decided per subscription, even when publication waits on sibling subscriptions. A successor replay can release publication after applying its rows. The older window rejection preserves its Error identity. The archived raw-publication decision at `79eec745f` concerns direct subscriber folds at applied partial commits. The current lifecycle model buffers replacement delivery while reacquisition is pending. The #2310 comparison concerns the subscriber's membership when reacquisition applies. [Architecture](../../../packages/db/src/query/live/ARCHITECTURE.md)

| Part | Job | Distinguishing witness |
| --- | --- | --- |
| Authored applied rows and requested range | Compute the complete graph independently by order, slice and correlation. | Marker-first preload reaches ready with a real inner-join result. |
| Last complete graph and current window | Predict held reads independently of provider and graph progress. | Eager parent rows for the requested page already exist while its children wait. |
| Subscription identity, active work and ordered failures | Select the replay Error that a waiting move can receive. | The first failed acquisition belongs to a sibling that still loads when the include replay rejects. |
| Current replay and obsolete acquisition | Give only applied current requests authority over recovery. | A superseded acquisition answers successfully or rejects while its successor is held. |
| Initial-query readiness | Select the initial coverage rule and the established move barrier. | A late keyed answer after retry exposed the overbroad first repair. |
| Public facade identity and subscriber checkpoints | Check the graph that users can read during publication, including unchanged bucket handles. | Success can update the contents of a retained facade even when its parent value keeps the same reference. |

The model can recompute data values from authored provider facts. Error selection uses a separate observation of adapter subscription tokens, acquisition settlement and logical retirement. Sharing the publication hold does not supply authority over an individual subscription's verdict. Raw applied receipts, adapter cancellation mechanics, and first-ready lifecycle behavior retain their existing contracts.

## Initial evidence and controls

- **Reconstruction.** The historical seed paths decoded to the literal issue histories. #2294 at `82c5f999b` used seed `-2135028650` and path `249:0:1:1:1:1:1:5:6`. #2315 used seed `963116110` and path `318:2:1:6:5:7:6:6:6:6:9` at `a5c4986a`, and seed `112008075` and path `431:3:2:3:3:6` at `c9c04f88` and `85392bd1d`. Each failed at the reported comparison. Current main ran the decoded literals through the shared driver because the oracle framework and generator revisions changed. The #2294 neighbor `521312968` is retained from the documented literal. [Release neighbor](2026-10-29-pr-2171-deferred-oracles.md#shared-source-replay-with-late-include-demand)
- **Deciding cut.** With two marker subscriptions, the join's load 16 for key 1 failed first in the throw history. Join requests 14 and 15 still held work when include load 17 for keys 3 and 5 threw and decided the include replay. The move returned Error 17. In the rejection-only history, join load 10 for key 2 failed first. Join load 9 was pending when include load 8 for key 1 rejected and decided the move. It returned Error 8. Numbers are zero-based acquisition indices in their respective diagnostic traces. The archived R03 covering-account issue remains a distinct diagnosis.
- **Reach.** The finite graph grammar ran 120 controlled histories and 60 actual Query histories. Both received 60 held window moves. Core also reached 60 held replays, 60 canceled late responses, 60 held successors and 60 quiet recovery checkpoints. It varies three include forms, direction, width, overlapping and disjoint pages, genuine rejection and two obsolete outcomes. There are four deciding-throw and two deciding-rejection histories, plus eight quiet initial-window histories across two directions, two widths and both sibling settlement orders. Existing run budgets remain in place.
- **RED.** On unchanged production, all 60 generated explicit-window histories failed the callback snapshot comparison in each receiver. The core successor-replay histories passed. An independent probe reproduced both the singleton and array forms before the first source change. Its held moves exposed the requested parents with empty children while their operation promises were pending.
- **GREEN.** The production change leaves initial coverage with the existing readiness mechanism and tracks ready-window lazy acquisitions with the existing ordered publication hold. The full core run passed 1,655 tests in six files. The Query run passed 68 tests including readiness and the shared receiving oracle. Four additional ordered-work and callback metadata oracle files passed 7,674 tests on the final source. Both package TypeScript checks, changed-file oracle lint, scoped ESLint and `git diff --check` passed. The late-keyed preload histories distinguish the final ready-window guard from the broader first candidate.
- **Mutants.** Removing enrollment in the ordered publication hold failed 60 core window histories at the callback comparison. Cloning the replay Error failed all six identity histories at object equality. Waiting for every sibling and choosing by subscription registration order failed the same six histories at the deciding checkpoint. The targeted gap report killed all three authored mutants across the selected properties. The broader gap run used the earlier candidate and reported additional runner failures. Its ordered-work and metadata suites passed when run directly on the final source. Checker calibrations also reject a downstream callback with incomplete children and a quiet recovery that replaces a still-active facade.
- **Weight.** The final minified package delta was +20 gzip bytes and +13 brotli bytes. The app scenario gained 22 gzip bytes and lost 34 brotli bytes. The final change drops the first candidate's wider enrollment helper and reuses the existing participant promise, ordered hold and window state. The remaining condition distinguishes already-ready windows from preloads.

## Process and limits

Each retained model part has a distinguishing case. Erasing the prior complete graph admits the original premature publication mutant. Erasing subscription identity recreates the historical false failure. Erasing the distinction between the canceled and current replay admits obsolete coverage. Replacing the quiet comparison with a later rescue snapshot can hide a stranded ready window. Erasing first-ready status recreates the initial-load regression in the first candidate. Root IDs alone miss the corrupted child and facade controls.

The finite grammar excludes a canceled request applying new request-scoped rows. The driver supplies an obsolete response while suppressing those writes, as the adapter contract requires. Quiet recovery compares the full graph after the successor applies while preserving the failed move's original outcome. A graph can notify in multiple layers, with each callback judged on its own coherent reads. Stable facade identity is checked for buckets that stay active in these histories.

The graph coverage exercises a one-level include and one downstream live query. The actual Query receiver controls provider responses for established window moves. Successor truncates and the marker-first preload retry are controlled core histories. The broader archived covering-union schedules, provider-specific Electric and framework scheduling, and arbitrary nesting remain outside this evidence. The raw-publication reference was reviewed separately from the released cleanup/restart fix. No new product law was required for the reproduced defects.

## Independent review and RED verification

Three source reviews examined publication, cleanup and preload, and Error attribution. They compared the existing checks with Atomic window publication, Initial readiness, Replay participants and failure, and Coherent publication. The reviewed defects follow those laws.

- **Late include retention.** The release revision `82c5f999b` published row 3 where the previous window was empty. The current generated check uses adapter receipts to require a still-current late include and a source marker change that makes a different rank eligible. It compares reads and any subscriber callbacks at that cut. On the current branch, both campaigns reached the declared state in five constructed and eight independently drawn histories each. Removing the source replay hold from graph publication reproduced the same row leak in the strengthened owner.
- **Equal restored row.** Restoring the original equality-suppression behavior in `CollectionSubscription.pushChanges` failed at command 5 of the maintained #2310 history. The subscriber emitted a delete for `b` with value `1` when the independent fold expected no batch. Current production passes that history in the maintained lifecycle owner.
- **Deciding replay Error.** On unchanged production, the fixed and random campaigns each reached five constructed histories per failure kind. The six retained histories require the first failure to leave the move pending and the deciding rejection to preserve the old window. A mutant rejects at the same deciding point using the earlier sibling's real Error object. The oracle rejects it at the identity comparison. The historical comparisons gave the earlier failure authority over both subscriptions, producing false failures on the reported traces.
- **Marker-first preload.** The driver records when the keyed root acquisition has actually applied and whether it did so before retry admission. On unchanged production, both campaigns find a first-ready callback with `[]` where the ascending one-row inner join owes rank `[10]`. The quiet read in the earlier experiment concealed the failure. The keyed-after-retry constructed histories pass.
- **Publication observations.** Core and actual Query now compare each preload receipt, the root window and Error at the window operation's own receipt, callback graph snapshots, and established subscriber folds. The existing finite histories remain in the campaign as fixed inputs. An attempted split of two keys within one demand plan produced one batched acquisition. Evidence for independent include-plan settlements would require a second plan.
- **Overlapping move.** A first probe canceled and restarted the acquisition when the only parent left. The generated two-parent history retains a parent in the overlap and verifies that the exact pending acquisition remains active across the move. In the ascending array case, the old window shows parents `[1, 2]`. The move publishes `[2, 3]` with empty children, reports offset `1`, and resolves while the sole acquisition for key `3` remains held. Both core and the actual Query receiver reject this history with the earlier publication candidate applied. This production defect and the first-ready defect keep the cluster open.

Run the core comparison from `packages/db` and the Query comparison from `packages/query-db-collection`.

```sh
pnpm exec vitest run tests/query/load-subset-replay-refinement-oracle.test.ts --coverage.enabled=false --typecheck.enabled=false
pnpm exec vitest run tests/ordered-include-publication-query-oracle.test.ts --coverage.enabled=false --typecheck.enabled=false
```

The fixed campaign seeds are `2294`, `2315`, `2326`, and `20261030`. The unchanged Query baseline aliases `@tanstack/db` to the selected baseline source so the receiver uses that revision even when sharing installed dependencies. Production repairs and the changed-function gap ratchet remain pending for the newly confirmed failures.

With the earlier publication candidate applied, the complete edited core suite passed 579 tests and failed 11 at the two confirmed defect classes. The Query receiver passed 132 tests and failed four at the overlapping move. Five neighboring core suites passed all 1,250 tests. Both package typechecks and scoped ESLint passed. The changed-file oracle lint passed with the pinned framework packages available from the prepared Arca checkout.

## Participant coverage before production repair

The model computes both child relations from disjoint correlation keys. The driver can settle either plan first when both read the same Collection and when they read different Collections. A state counts only when the first response applied its selected rows or rejected, the second receipt is still active and its selected rows are absent, and the comparison runs at that cut. When the first response succeeds the operation must stay pending. When the first response rejects the operation can already reject with that Error. In both cases the prior window and callback graph stay public until the second response, and a late successful sibling cannot release a failed replacement.

The disjoint-window controls retire a held acquisition from either a progressive source update or an earlier explicit move. They check the winning publication and both callers' receipts while the old transport is still held. The old transport then succeeds or rejects. Its response cannot alter the public window or report its Error. A shared facade gets one delivery recorder so two parents using that handle do not duplicate its event stream in the oracle's fold.

The contrasting supersession expands the first window, then narrows the second window to the added keys. The same pending acquisition serves both callers. Both receipts must settle on the winning window after those rows apply. This history kills the two mutations that remove resolution of the previous logical participant. The covered-shrink control also checks a later move after reducing the current window without a new acquisition.

On unchanged `371e40d48` the two-plan histories reject incomplete window publication in both receivers. The existing candidate passes the two-plan and retirement histories. A scratch production mutant that enrolls only one include participant per window generation fails in both receivers when the first response releases an incomplete graph. A separate comparison control makes a move keep waiting at the cut where only retired work remains. The generated-history check also rejects a trace missing its required acquisition premise.

The same-source successor histories keep the previous publication through a late include failure and a marker change. The next truncate cancels pending predecessor acquisitions. At quiet settlement two subscription tokens have applied current responses and the canceled predecessor responses have settled. Before any rescue truncate or `setWindow`, the oracle compares ordered rows, inline includes, settled window and health. Seed `2294` and the random campaign each reached five constructed successor histories on unchanged production and with the earlier candidate. A scratch mutation that removed the successful replay's graph scheduling call stranded the replacement. The shared oracle reported empty rows where the independent model owed the new window.

An ordinary post-ready source update starts an include acquisition outside any window operation. When it rejects, the progressive result remains ready and query health reports the injected Error. The production driver records the host's `unhandledRejection` event for the exact injected Error as a separate observation. Removing the participant's rejection handler yields that event and fails the shared comparison. Other host errors still reach the runner.

The candidate passed all 69 focused participant tests in each receiver. The 19 constructed cases each reached five histories in each fixed-seed and random campaign per receiver. Both package typechecks, scoped ESLint and `git diff --check` passed. The full earlier candidate run with the participant and successor witnesses still showed the known overlapping-move and first-ready failures.

Both final-grammar baseline failures replay directly with `TANSTACK_DB_ORACLE_UNIT='random seed: generated'` and path `0:0:0:0:0`. The core property `replay.ordered-include-participants` uses seed `-954794450`, and the Query property `replay.query-include-participants` uses `2062619292`. Each replay ran one test and rejected its root publication callback.

The Arca mutation run used seed `2326` and two passing owner selections. It selected all 25 mutation sites in `CollectionConfigBuilder.beginDemand` by TypeScript method range. All 25 stable keys match the first report, whose passing selection covered 314 core tests. The final selection covered 351 tests, preserved all 10 earlier law kills, and added 11. It includes the existing ordered-join oracle, which rejects removal of the unsettled-demand marker. The two live production REDs were excluded from the passing mutation baseline. They still run in the ordinary oracle suites.

| Mutation | Result before the admission histories |
| --- | --- |
| `M279`, flip the default pending argument | Unreached. The only source caller supplies the argument explicitly. |
| `M291`, remove the optional receiver guard | Survived. The builder attaches its Collection before it starts source subscriptions. Inside the same branch, the earlier `trackSubsetLoadOperationPromise` call already requires that receiver. |
| `M294`, stop forcing the ordered publication hold | Survived. These histories do not distinguish a delayed include admission from a hold already established by other ordered work. |
| `M302`, require a previous deferred participant | Timeout in the broader selection. The covered-shrink probe passes with the mutation, so it does not establish the missing-participant premise at the affected call. |

At this point the four mutations were still open under the changed-function ratchet.

## Delayed admission and synchronous coverage

The delayed-admission history begins with a complete window. A rank change
starts held marker work for a row just beyond that window. The driver requests
a wider window while the marker receipt is pending. After `setWindow()` has
returned, the marker applies and admits the new include. The driver verifies
that no include request existed before the marker response, that the marker
row applied, and that the new include request is still active with its rows
absent. The independent model requires the old rows in every callback and a
pending move at that cut. The last response either publishes the complete
window or rejects with the exact injected Error and retains the old window.

The synchronous history preloads with an actual synchronous subset receipt.
Expanding the window starts an asynchronous request for a new key while the
first key remains covered. A previous demand exists without a deferred
participant. The window must keep its old rows and then settle on the expanded
graph. The program uses the same comparison as delayed admission. Synchronous
receipt coverage uses the controlled core adapter. The delayed include uses
both controlled core and the actual Query Collection.

The fixed and random campaigns each reached five constructed histories per
applicable state in each receiver. The candidate passed 17 core and 11 Query
tests, including controls that omit the recorded acquisition premise. On
unchanged `371e40d48` both receivers rejected incomplete subscriber publication.
Removing the forced hold reproduced that callback failure on both paths.
Requiring a previous deferred participant instead produced a `TypeError` in
the synchronous expansion. Its window receipt failed the core comparison.
Both package typechecks and scoped ESLint passed.

Both unchanged-production failures replay directly with
`TANSTACK_DB_ORACLE_UNIT='random seed: generated'`. The core property
`replay.ordered-include-admission` uses seed `-1884839210` and path `0:0:0:0`.
The Query property `replay.query-include-admission` uses seed `-1665761385`
and path `0`. Each replay ran one test and failed at subscriber publication.

The follow-up report `07f2da6cea91` used seed `2326` and 368 passing baseline
tests. It killed `M294` and `M302`, raising the count to 23 of the same 25
stable keys. The only caller always supplies the `pending` argument. The
function also requires an attached Collection before the optional receiver
check. Removing the unused default and the redundant optional access removes
the last two mutation sites. The post-trim report `8ce349245863` at the same
seed killed all 23 remaining mutations with zero gaps. Fifteen keys matched
exactly. Eight were re-anchored by the trim and retained the same edits and
law kills. The final oracle replay matched all 23 post-trim stable keys.
The complete core suite passed 667 tests and failed 12 at the overlapping
window and first-ready defects. The complete Query run passed 217 tests and
failed four at the overlapping-window defect. Those production fixes belong
to the next pass.

## Second independent review and production repair

Three reviewers challenged window participation, initial readiness, and
subscriber and Error observations. The existing atomic publication,
initial readiness and subscription-scoped replay laws governed the new
counterexamples. Law 9 now states when progressive publication resumes after
a failed demand, so it agrees with the ordered-window and replay holds.

| History | Failure before its repair | Required observation |
| --- | --- | --- |
| An overlapping move retains an include acquisition | Root callbacks expose the new window while that acquisition is held. | Reads and callbacks keep the old graph. The move waits. On success both parents share the retained facade. On failure the caller receives the exact Error. |
| Demand starts for an excluded upstream row before or during a move | The unrelated response holds the requested window's receipt. | The selected window publishes and settles while that response is still pending. |
| A failed window is retried with identical bounds | Core publishes empty children. Query can also return the cached Error for the failed acquisition. | Reacquire the exact missing coverage, apply its rows, and then settle. A successful source replay establishes coverage without another fetch. |
| A disjoint move supersedes one with a failed sibling and a held sibling | The newer caller receives success while the old failure still holds its graph. | The older caller gets the original Error. The newer caller observes its installed graph when its own work applies. |
| Marker-first startup followed by an ordered failure | First-ready can observe an empty result. A check that simply waits behind the failed hold can strand preload. | Keyed work supplies the initial window before first-ready. A failed explicit move receives its Error. If it changed the bounds, preload uses the settled bounds. |
| The ordered root fails before keyed demand starts | Preload does not reject with its required acquisition's Error. | Preload rejects with that exact Error while unrelated marker work is held. |

The overlap, upstream, retry and supersession histories run through core
and the actual Query collection. Query records the matching provider
transport and core identifies the adapter receipt. The replay-covered
retry and startup order histories use controlled core. Each family
declares reach and has constructed units in the fixed and random campaigns.
Every observed window receipt checks the installed rows and settled
window. The driver also compares the root and downstream subscriber folds
at window cuts, including a cut immediately after `setWindow()` returns.
The startup driver follows the original keyed acquisition and observes
first-ready, preload fulfillment, and explicit retry fulfillment before
rescue. A broad retry that supplies the expected rows would fail the
keyed-only case's receipt check.

On Arca the complete replay suite passed 723 tests, the Query receiver
and its readiness suite passed 241, and eight neighboring suites passed
2,550. Semantic production mutations rejected adoption of excluded
upstream work, omission of retained window demand, retention of a
superseded failure, omission of same-window reacquisition, reuse of a
cached Query Error, loss of replay-established coverage, omission of the
initial-window restore, and both wrong startup error decisions. The
changed-function census is a separate gate. The new outer-window
admission property passed 20 tests and killed all 16 mutations in its
admission block at seed `2326`. Deferred window requests and generation
handling during source recovery still have surviving mutations in the
broader report.

The final shipped-size comparison measured +356 gzip and +312 brotli
bytes for the DB package, and +393 gzip and +441 brotli bytes for the
app scenario. Dropping a redundant readiness guard preserved all 2,869
selected core tests and 241 Query tests. The remaining production code
identifies which demand follows the window, retries a failed acquisition
with the same bounds, and restores the settled bounds when a failed move
overlaps first preload.

## Deferred call receipts and demand reentry

Atomic window publication governs the deferred move. The model uses the
authored rank order and requested bounds. It checks the return value, the
window at each receipt, and callback-visible rows between settled reads.
Constructed histories cover cached and pending winning windows, rejection
after two failures in one replay, retirement of the last demand, a successor
replay started from subscription readiness, query reload, and either omitted
bound. Each of the nine states in the first complete run reached five
histories per constructed unit in the fixed and random campaigns. Those
campaigns passed 32 tests. The source-recovery report `d93402ddc6df` killed
all 22 selected mutations at seed `2326`. One mutant allowed a superseded
window to become public between settled reads. Another let the older caller
resolve before the successor replay finished. The simplified replay verdict
getter passed report `72e591f5b49e` with both mutations killed.

In the two-acquisition history, the earlier candidate rejected a move made
under the retained failed replay with the last transport Error. The
subscription had already selected its first deciding Error. The move now
returns that subscription's existing completion, so the replay owns the
Error at both receipts. The generated core history holds the second
acquisition after failing the first and makes a call before and another
after the deciding rejection.

Laws 6, 16 and 17 govern reentry from `health:change`. A successful initial
window has two visible parents. A source update requests a new correlation
key. The adapter rejects the resulting multi-key acquisition. The first
request error invokes the app callback, which moves to a disjoint window or
retires the display demand entirely. The oracle measures the current failed
acquisition and the callback's successor before judging quiet health and the
successor receipt. Both core and the actual Query receiver reproduced a
retired request error. The fixed-seed supersession reached the failure at
`0:1` in core and `0:0` in Query under seed `2326`. The earlier production
loop continued reporting outcomes from the state captured before the
callback. Production now looks up the segment's ownership for each key.

Run the core and Query checks from their corresponding package directories.

```sh
pnpm exec vitest run tests/query/ordered-window-replay-calls-oracle.test.ts
pnpm exec vitest run tests/ordered-include-publication-query-oracle.test.ts
```

The first repaired run passed 863 core tests, 252 actual Query and readiness
tests, and 2,550 neighboring tests. The stale-demand guard report
`7c524a9a703a` killed all six mutations in its selected range. The narrower
`recordOutcome` report `571ad0aaa010` killed 13 of 20 sites. Adding the
partially retired and superseded key checks raised the count to 18 of 20 in
`bf2615ffec4d`. Restoring the original loop failed the reentry comparison
in the authored mutation report `4ef162fa83d8`. The component witness uses a
real subscription and observes individual key results and the controller
receipt. The full method report `db0112f33bfe` killed all 20 mutations.

The ordered repair oracle proves that a source write can apply during a failed
repair while public callbacks still retain the old window. It compares the
retry cut at 249 ms and 250 ms, with a synchronous throw and an asynchronous
rejection. All 11 tests passed. Report `f4120f7850ce` killed three of five
sites in the reset block. A second property overlaps two ordered union
repairs. One prefix partially applies and rejects while the peer prefix is
held. The peer then applies and starts a tie request before the first branch
retried. The oracle requires the prior union at each cut and the recomputed
union after retry. The constructed unit reached its measured schedule five
times in each campaign. The single-branch and overlapping campaigns passed 19
tests. Report `2f2e40c94c60` killed all five reset mutations, including the
two earlier survivors.

The correlation diagnostic oracle passed 11 tests, with each indexed and
unindexed case reaching five histories per constructed campaign. The
expanded owner selection killed all seven lazy demand-plan mutations in
report `179b243ddc90`. The reentrancy owner passed 14 tests across ordered
startup and two graph callback entry points. Report `39cec56c610d` killed all
six selected reentrancy mutations. The exact-retry model compares the adapter
option for an identical failed key set and for a changed key set after a
failed replay. Report `b97977df097a` killed all five selected retry mutations.
The replay-verdict owner also starts new demand inside the health callback
of a successful replay and then narrows the window onto the held acquisition.
This distinguishes old keys covered by replay from new keys still pending.
The complementary history grows demand after a failed replay from a segment
that had failed in ordinary operation. The replay verdict report
`baeb8b591480` killed all seven mutations in `clearRequestErrors`.

The delayed grandchild campaign holds the middle acquisition at return,
applies it, and observes the new leaf acquisition while the previous window
stays public. Core and actual Query compare both levels and require a complete
replacement at subscriber delivery. Both receivers also judge late errors for
a partially retired segment and for a key covered by a later segment. Only
controlled core authors truncates. The ordered repair owner uses controlled
timers. The mutation counts apply to the reported method ranges and test
selections.

The root-loader history first fails a progressive include route. A widening
move then starts an indexed root request that restores the visible parent's
previous correlation in its own synchronous commit. The oracle checks the
applied root row, root and include snapshots, move receipt, and absence of
requests for the retired key. Both campaigns reach the loader's restoration.
Report `8e72ad7df75b` rejects the mutation that runs retries before processing
the resulting graph input. A separate history cleans up from inside the retry
callback and requires `AbortError` and a complete restart.

The generated restart variant starts a new preload synchronously from the final
`cleaned-up` callback while the retired retry is still on the stack. The driver
holds the replacement acquisition and delivers the retired response first.
The comparison checks the original caller's `AbortError`, provider keys and
subscription identity, callback rows, and settlement of the replacement window.
The architecture's cleanup and restart contracts govern this cut. Both
constructed campaigns reached it five times. All 17 selected tests passed.
Removing the current-run check after the retry left the replacement unsettled
after both controlled responses. Report `daea21781d2c` killed the selected
mutation in fixed seed `2326` under the retired graph law. The stable key is
`src/query/live/collection-config-builder.ts#CollectionConfigBuilder.maybeRunGraph:if-false:if ( ! isCurrentSyncRun ( ) ) return~3`.

The same-key route history changes a parent projection after the requested
window has started an include acquisition. The current provider predicate and
its keys stay the same. Atomic window publication requires the old page while
the provider is held and the fully recomputed page at the move's receipt.
Core and actual Query each reached the held route change five times in both
constructed campaigns on the candidate over `d3aec600e`. Removing the
unchanged-demand return in `CollectionSubscriber.setDemand` released the
window too soon. The fixed and random units in both receivers rejected the
incomplete window observed in a subscriber callback. The receiver using
the normal Query configuration passed against the built DB package.

The root-failure oracle also delivers the joined markers to start a keyed
root acquisition, then removes the markers before the broad ordered root
fails. The recorder observes that the keyed acquisition was aborted before
the failure. Initial readiness still requires the broad root's Error to
reject preload. The constructed history reached that cut five times in each
campaign. All 14 selected tests passed on the candidate. Removing demand
retirement in `CollectionSubscriber.setDemand` left preload pending at the
deciding cut. The oracle rejected that mutant in both constructed units and
both generated campaigns.

The window-call driver now observes whether initial preload settled after
releasing its controlled provider responses. Omitting lazy-demand settlement
or omitting the subscription's settlement handler previously timed out.
Each mutant now fails at the missing preload receipt in core and actual
Query. In each failure the requested child key had applied and the live-query
Collection was still loading. The candidate passed all 68 core window-call
tests and all 23 tests in the Query window-demand property.

The temporal owner retires a keyed acquisition from inside `loadSubset`.
The adapter checks its signal before it installs rows. The active control
applies its rows at the same boundary. The two constructed campaigns each
reached retirement five times and all 11 tests passed. Removing the signal
forwarded by `startSegment` let that same provider apply retired request
rows. The oracle rejected the mutant in both constructed units and both
generated campaigns. This evidence uses a real core subscription and a
controlled adapter.

The synchronous admission comparison now measures preload fulfillment after
the adapter returns an applied receipt. Removing synchronous demand settlement
leaves that preload pending. Report `8ef1da0ad43e` passed the 99-test baseline
and killed all 15 mutations in `CollectionSubscriber.setDemand` at seed `2326`.

The keyed replay property observes an obsolete response while the replacement
is still held and again after its rows apply. All eight tests passed. Skipping
the replay wait fulfills the demand too early. Waiting for the replay without
settling the demand leaves that plan pending after the replacement applies.
Both wrong designs fail the constructed and generated comparisons.
The added-key variant rejects a new acquisition before the earlier keys
finish replaying. The new key's Error belongs to the replay verdict. It
cannot appear as a standalone key outcome or reject the grown demand early.
Each constructed campaign reached that cut five times. Removing the replay
check fails the held comparison in both constructed and generated units.
All 11 tests passed with the check in place. The adapter callback always
receives the segment's own signal or the subscription's acquisition signal,
so the optional read of that signal has been removed.

## Nested demand through routed sources

The first probe supplied the winning leaf during preload. Its callback was
complete, so that failure exposed an insufficient history premise. The
corrected subquery restricts its middle rows by the enclosing parent before
selecting the leaf. The driver verifies the selected middle rows were already
applied, the exact winning leaf keys are requested after the move, and the leaf
rows are still absent. The direct-include control holds the middle acquisition
first and measures the same leaf cut after it applies.

Atomic window publication and nested propagation require the prior complete
page until those leaf rows apply. On the unrepaired candidate, both core and
actual Query published row 3 with middle row 3 and empty children at the held
cut. The fixed and random constructed units in both receivers rejected that
callback. The compiler now forwards the enclosing include's placement through
its `FROM` subquery. The top-level query's own window still comes after its
upstream sources. Each constructed campaign reached the corrected cut five
times in both receivers. The nested and upstream controls passed 12 tests per
receiver.

The routed `JOIN` source and `UNION ALL` branch reproduce the same incomplete
callback. The joined shape holds a middle acquisition, then observes the
selected leaf request after the middle rows apply. Each boundary now carries
the enclosing include's window participation with its parent routes. The
same comparisons reject each of the three propagation omissions independently
in core and actual Query.

## Current main verification

On unchanged `d3aec600e`, the expanded oracle fails all five selected core
units and all three Query units. The held move, reused demand, and identical
retry fail the publication comparison in both receivers. The two marker-first
startup units fail at the first-ready callback before recovery.

The integrated Arca run with the restart variant passed 934 core tests,
264 Query and readiness tests, and 2,609 neighboring tests. Both TypeScript
programs passed. The direct facade metadata test selection passed
337 tests. The mutation runner hit `Digest already called` outside the facade
tests in both worker pools. In a separate checkout, the same operator edit
made 237 tests fail, including the facade interval and nullable facade
comparisons for metadata. The narrowed lexical ancestor witness catches the
wrong scope validation argument at query construction.

The typed candidate over `d3aec600e` passed 949 core replay tests, 276 Query
and readiness tests, and 3,166 neighboring tests after the compiler argument
cleanup. The Query run used the normal package configuration and the newly
built DB package. Both full TypeScript programs, scoped ESLint,
`pnpm lint:changed`, and `git diff --check` passed.

The minified package comparison against `d3aec600e` measured +236 gzip and
+342 brotli bytes for `@tanstack/db`. The tree-shaken app gained 305 gzip and
187 brotli bytes. The routed include changes forward the existing window
participation and reuse its existing publication barrier.

The compiler argument cleanup's focused report `477fa5755a47` rejected six
of seven changed-line mutations. The surviving argument flip skipped root
lexical validation. The alias-scope owner's generated sibling capture now
compares the scope rejection and whether the query accepted public rows.
The Identity section permits capture of a real ancestor and rejects capture
of a sibling whose alias happens to match the nested source.
Each of eight constructed shapes reached its state five times in both
campaigns. The fixed generated run had eight root and twelve include hits.
The recorded random run had ten of each. Both missing-reach calibrations
passed. Report `07846458367e` rejected the remaining skip at scope admission
with seed `2326` and passed the 31-test unmutated baseline. Together the two
reports account for all seven changed-line sites in the focused selection.
The cleanup removes the literal that marked `FROM` subqueries as ordinary
sources. Reintroducing the previous wrong classification as an explicit root
flag still failed seed `2326` at the unrelated upstream retry checkpoint.

## Source input from inside an include retry

The selected route determines which include acquisitions can retry. Work
started for a key becomes obsolete when an applied source change removes that
key from the selected route. Atomic window publication and laws 6, 7 and 12
govern this boundary.

The history establishes two includes over separate Collections and records
both request Errors for the parent's new key. The first retry changes that
parent's correlation synchronously. The driver reads the applied parent row
before the provider returns. In both the controlled core and real Query
receivers, the prior candidate called both providers for the now-retired key.
Both fixed-seed `2326: forward include order` units failed at `include retries
after the parent update` with two attempts where the model owed one. The
model also compares row contents at the window receipt. A neighboring case
changes an unrelated field and a second control applies no input. Both keep
the failed key needed by the second include.

The builder now routes synchronous input before attempting another pending
retry. It continues after the graph routes the new rows. Removing that check
reinstates the second acquisition for the retired key.

Both receivers passed all 26 units in the expanded property. Each of the six
constructed shapes reached its declared state five times in each campaign.
The fixed generated run reached each of the three states four times in each
receiver. The three missing-state calibrations passed in both paths. The
focused retry-block report `0a4f5883a8df` killed eight of 11 mutations at seed
`2326`. The three survivors force an early return or force a pause in the
retry pass. Forcing a pause still admitted both needed requests before
`setWindow()` returned in the no-input probe. Those sites remain open under
the changed-function audit.

After this repair, the minified comparison against `d3aec600e` measured
+247 gzip and +310 brotli bytes for `@tanstack/db`, and +314 gzip and +137
brotli bytes for the app scenario.

## Successful synchronous retry clears request errors

Law 16 requires a request error to clear when its matching demand succeeds.
The core driver establishes two failed include requests, then retries that
window with both adapters returning `true` for an empty result. It records
both original Error objects before the retry and checks both synchronous
receipts before judging the resulting window and health. Actual Query runs
the asynchronous comparison. The synchronous receipt belongs to core's
controlled adapter because the Query refetch returns a promise.

On the preceding candidate, the fixed-seed forward synchronous history
recorded two retained request errors with correctly empty includes and a
fulfilled window move. It failed at `include retries after the parent update`.
The repair sends synchronous receipts through the same key-outcome judgment
as asynchronous receipts. The complete retry and temporal selection passed
all 1,036 core tests with the repair.

Putting back the old synchronous settlement left both errors visible again.
The segment now stores a promise only when it has to wait and leaves its
receipt state unset before the provider returns. This removes the redundant
`true` value and `starting` field. Report `8f705a2ffb37` rejected 29 of 31
mutations in segment creation and settlement. Both survivors enable the
subscription's separate load-status tracking, the behavior already open in
the earlier segment report.

The final segment representation leaves the package at +229 gzip and +341
brotli bytes against `d3aec600e`. The tree-shaken app measures +298 gzip and
+155 brotli bytes.

## Include routes from adjacent UNION ALL branches

Identity and nested propagation require each union row to carry the include
relation its own branch exported. Both branches can use the same field path.
The model compares each row's child relation after preload and when a child
moves from one branch parent to the other. It also judges the root subscriber
callback during that move. The grammar varies branch order and direct output
or a structured outer projection that moves the include into a nested field.

Both forward constructed histories failed on unchanged `d3aec600e` and on
the preceding candidate at `preload` with one branch's children missing.
The compiler now qualifies the include route keys at the same boundary that
qualifies union row keys.
Both campaigns reached each of the four constructed shapes five times. The
fixed-seed generated run reached four direct and eight projected histories.
The four selected context, projection, scope and union suites passed all 582
tests on Arca. The property uses core eager Collections and inline arrays.
Removing the branch qualifier from both the route declaration and its row
tag again removed one branch's children at preload in both constructed
shapes. After simplifying the route guards, the package measures +297 gzip
and +278 brotli bytes against `d3aec600e`. The app scenario measures +381
gzip and +212 brotli bytes.

The compiler audit found three unused fields in the compiled include
descriptor, including `parentProjection` and both correlation refs. The
compiler reads those values from the query IR as it builds each include.
Removing the redundant copies eliminates their mutation sites.

The union grammar also covers a plain branch and two parent keys in the same
branch. It records failures from the public query path as observations so a
crash cannot bypass the comparison. An enclosing include applies parent
routes to both branches. Removing the routed public-key encoding collapses
two contributions under `0:undefined` and fails at preload. With the
existing union metadata owner, report `1614975657d3` passed its 2,002-test
baseline and rejected 17 of 19 changed-statement mutations. The open sites
change the guard that copies metadata and route tags.

After removing the unused descriptor fields, the package measures +280 gzip
and +319 brotli bytes against `d3aec600e`. The app scenario measures +355 gzip
and +123 brotli bytes.

The integrated run after the descriptor trim passed 982 core replay tests,
302 Query and readiness tests, and 5,437 neighboring tests. Both package
TypeScript programs, scoped ESLint, `pnpm lint:changed`, and `git diff --check`
passed. Query used its normal configuration with the freshly built DB
package. The subsequent enclosing-include driver also passed core TypeScript
and scoped ESLint before the two-owner mutation run.

## Descriptor preservation and publication after rejection

The authored value boundary requires a structured outer projection to read
the same field value from each union branch. The descriptor property varies
branch order and the enumerability of a functional branch's own data field.
Each field form reached five constructed histories in both campaigns. The
fixed-seed generated unit reached seven enumerable and three nonenumerable
histories. Forcing the copy guard true or joining its tests with `||` dropped
the nonenumerable value at the outer projection comparison.

Under Atomic window publication, a same-bounds retry waits for any include
whose coverage still needs repair. The core retry property starts with two
failed includes and uses truncate replay to repair one. Each campaign
reached five constructed histories for each combination of include order
and repaired side. The fixed-seed generated unit reached three additional
single-repair histories. Forcing an early return after the recovered
include, returning an absent current-run result, and forcing an unconditional
pause each failed at the held surviving retry cut. The other ordering
controls for a retry that needs an acquisition before the first graph step.
This truncate schedule uses a controlled core source.

After a rejected joined-filter move, an ordinary marker commit cannot
release the requested window. The property reached five constructed
histories in each order and twelve generated histories in each campaign.
Changing either comparison in the rejection guard let the callback expose
both rows while the reported window still held one. Both mutations failed
after the marker receipt at the ordinary marker comparison. The driver
uses an eager root and one controlled keyed join source.

The isolated tests passed all 13 descriptor tests and all 58 selected retry
and joined-window tests. Each edit was applied alone to the same production
snapshot, with a passing unchanged control.

## Reentrant receipt and ordered failure authority

The same-key history repeats the starting acquisition's exact key set in
reverse order inside the adapter callback. The controller owes the original
receipt after applied settlement. The driver records the empty held cut and
the applied keys inside the fulfillment callback. The fixed and random
campaigns each reached five constructed histories at that reentry. The
fixed generated unit reached two more. Removing the equal-demand check or
mistaking an intersecting active segment for failed coverage let the
original receipt fulfill while the provider still held the response.
The demand update no longer returns an empty flag or a ready value when no
change was admitted. Both runtime callers already skip those fields in
that case.

The replacement history slides the requested key set once, lets the old
overlapping acquisition fail while its replacement stays held, and repeats
the replacement's keys. Current production retains that acquisition and its
receipt. Dropping equality with the requested key set cancels the held
replacement and admits another acquisition. The oracle rejects that trace
at the held comparison. All nine focused tests passed on current
production.

The ordered failure property reaches a broad initial failure after a keyed
response applies. In an unwindowed outer QueryRef, preload must still fulfill
with the keyed rows. In the direct form, a ready same-bounds move can ask
for broad work again. A partial source write from its failing acquisition
must stay private. Allowing any ready keyed demand to excuse the ordered
failure leaks the changed payload to the subscriber. Forcing an outer
window restore breaks the wrapped preload comparison. The existing
ordered-repair oracle independently rejects the broader early-finish guard
at its held-repair comparison.

The joined-refill history deletes the current marker in a ready finite query
and holds the intervening root's keyed marker request. The adapter receipt can
settle before the keyed demand reports its outcome. At that cut, the root
adapter must still have provided no replacement row. After a rejected
or empty response, the query must finish the refill over available rows. A
rejection also reports its own error. The history varies order direction and
the gap between root keys. Both campaigns reach each held outcome five times
in constructed histories and also exercise both outcomes in generated runs.
The receiver observes the joined subscription's status and root adapter's
acquired rows at the receipt cut. It reads no builder state. This scope covers
one marker source and a positive LEFT-joined filter after readiness. It makes
no claim about a window move, replay, or arbitrary host scheduling.

On Arca, removing the new demand's unsettled marker fails the joined-refill
comparison before the root can legally advance. Keeping rejected demand
pending or suppressing the graph wake-up fails the final convergence
comparison. The window failure receiver also distinguishes a synchronous
adapter throw or invalid read from a successful operation. The window now
keeps the normalized error in one optional field. The simplified source
`9117a60270316d2c70779a0807606c099e0ce4162980c491d8928da94e9fc838`
passes 883 ordered-window, repair-publication, and replay-refinement tests.
Deleting the synchronous throw check fails those histories at `failed`.
These controls strengthen enforcement and validate a state simplification.
Both ordered-settlement mutations pass all 848 public repair and replay tests.
One always schedules the post-settlement graph turn. The other replaces the
scheduling conjunction with a disjunction.

A scratch diagnostic distinguishes both controls by counting exact scheduler
requests after each controlled receipt. The design keeps scheduler freedom.
The paired guard-removal trial passes all 2,419 public and provider-work tests
on both versions. The official size comparison changes the package by −5
gzip and +8 brotli bytes, the app by −14 gzip and +86 brotli bytes, and the
includes scenario by −6 gzip and +49 brotli bytes.

The physical work comparison found the difference at a valid public UNION
path. One bounded repair rejects without applying rows. A third, unindexed
LEFT-joined branch has already exhausted an empty window. When its unchanged
resident population grows from four to twelve, unmodified production reads
zero additional local rows at both the earlier and final rejection cuts. The
unconditional turn reads four and twelve rows at both cuts. The disjunction
reads four and twelve rows at the final cut when no peer remains pending.
Both variants retain the same public window and start no additional provider
request. The ordered-settlement guard retains this local-work bound.

The generated receiving oracle measures rows returned by the actual exhausted
subscription's ordered snapshot. It varies the unchanged population, verifies
the two real bounded repairs and their settlement order, and compares the
enlarged population with its smaller counterpart. It samples before automatic
retry. This abstracts elapsed time and permits any scheduler implementation
that keeps the measured local work independent of the exhausted branch's size.
Each rejection position reached five constructed histories per fixed and
random campaign. The final builder source is
`3a0e4d7c8743e74729facafc83150abb6073d6dced521777431302ae84aa62de`.
Forcing the settlement guard true produces six native violations at
`local rows`. Replacing `&&` with `||` produces four native violations there.
The exact controls preserve the observed receipt and public result premises.

The builder's final 34 unresolved exact keys were replayed on source
`3a0e4d7c8743e74729facafc83150abb6073d6dced521777431302ae84aa62de`.
The main selection passed 46 window, 29 joined-demand, and 760 health units.
It rejected 26 mutations at native comparisons. The focused window owner
also rejects a forced synchronous throw at the retry comparison. The
initial-root diagnostic companion starts a real held unordered root, then
delivers the failure report under development, production, and a host without
`process`. Its independent model uses frozen error 229, the authored cause,
and exact Error identity. Each environment reaches five constructed
histories per campaign. The 17 clean diagnostic units reject all five
remaining formatting mutations. This receiving cut confines the host
substitution to a synchronous report. The initial-root settlement owner
checks the adapter Promise path separately.

## Source-form union and collation

Named source union branches can each be a QueryRef that exports an include.
The existing include-route model now observes their separate outer
projections through a child move. Removing their source include descriptors
or dropping the QueryRef namespace route flag fails the preload comparison.
The routed Collection facade grammar also gives both branches the same
raw key and one branch a second key. Both candidates join the same anchor.
Removing the branch qualification or the source key component makes a
legal preload fail the distinct-occurrence law.

The union order property gives the sources opposite deterministic string
orders. It crosses source and result union syntax, branch order, and
query direction. Always taking the last source fails the ordered-label
comparison in each syntax. The source-form compiler now wraps each branch
once and routes the wrapped value if needed.

### Materializer receiver and pass-through enforcement

Nested materialization and propagation give one Collection facade to each
active bucket. The includes-collection owner now duplicates a QueryRef's
inherited inline array in two selected fields. Both paths must expose the
same ordered descendant facade and resolve the facade nested in each leaf.
Its array model predicts exact rows at preload, a value update, and a layout
change. A separate forwarding recorder counts the two authored facade edges
at adapter registration. Both order directions reach five constructed
histories per fixed and random campaign, plus generated histories.

The direct compiler witness for a query without includes retains its existing
pipeline-identity comparison. The generated pass-through property exercises
absent and explicit empty descriptors and optional custom root keys. It also
compares the absent facade and resolver. Each shape reaches five constructed
histories per campaign, plus generated histories. The old exact controls that
remove pipeline identity or discard either empty-descriptor condition fail the
new comparison on the unchanged helper. Dropping the facade property alone
leaves the promised field value `undefined`.

A materializer invocation now keeps one cache slot per descriptor. Its root
cannot also be its descendant, and all repeated descendants share the child
scope. This removes the unused second cache level. The pass-through object
omits the redundant undefined property and keeps its pipeline identity. The
final source `5ddc14ccf9fcde8f1e2215a4cb6b57ba386802172fbb44611e2aaafdca473292`
passes 81 selected materialization, compiler, and cross-formulation units
and strict scoped ESLint. All 42 exact sites in `materializeCompilation`
and `materializeRelation` produce native violations under the two receivers.
The controls include missing cache reuse, duplicate facade registration,
wrong materialization kind, lost layout callbacks and missing nested
resolution. The normalized keys are in
`/tmp/db-replay-materialized-native-r14-normalized-1201.jsonl`.
The receiver uses controlled eager sources, one fixed-depth repeated path,
two leaf rows, and ordinary writes. Provider timing and arbitrary facade
topologies have separate owners.

## Readiness after truncate from a subscription callback

The lifecycle law allows a status listener to start truncate replay.
Cancellation ends the old acquisition's readiness participation. The
replacement must reach the subscriber before the subscription reports
`ready`. Both generic and specific loading callbacks can start the replay
while the provider's first response stays withheld. The model compares
the held replay and the replacement publication with the obsolete response
still held. The driver verifies the exact predicate on both acquisitions
and observes that only the old signal aborted.

Before the repair, the generated property failed at `settled` on both
callback forms. Replay fulfilled and delivered the requested row, but the
subscription stayed `loadingSubset`. Installing the abort observer before
calling the status listeners lets cancellation release that participant.
The focused Arca selection passed all 60 tests with the repair. The
neighboring lifecycle and compiler selection passed 379 tests.

The load-result callback can also truncate before status tracking begins.
With the listener ordering repaired alone, that history still published the
replacement and stayed `loadingSubset`. Status tracking now admits only a
live acquisition. All 17 focused tests passed with both repairs and with
obsolete transport success or rejection after publication. Restoring the
old listener ordering failed the two status histories. Admitting a canceled
acquisition failed the load-result history at the same settled comparison.
Direct core snapshot admission is the receiving path.
Both campaigns reached five constructed histories for each callback.
The fixed generated unit reached two generic-status, four specific-status,
and two load-result histories. Each history later fulfills or rejects the
canceled response and compares status, rows, and request errors again.
With only the final oracle applied to clean `d3aec600e`, all three callback
forms failed at the settled comparison. Eleven tests failed and six passed
in the focused selection. The repaired source passed all 17.

## Outstanding mutation audit

The scoped reports close replay recovery, the retained replay verdict,
window reentrancy, exact retries, replay request-error decisions, key
outcome ownership, and overlapping repair resets. The placement check
exercises selected grandchildren and failed routes behind an
inherited top-K. The retry checkpoint report `c1b856e768aa` kills nine of ten
mutations. The generated restart variant rejects its remaining mutation.
The earlier changed-line selection omitted the source-health owner. Its
eight overlapping root histories and reach test pass on the current
snapshot. Seven histories reject removal of ordinary root error reporting
at the health comparison. The lazy demand owner rejects treating a failed
first load like a post-ready failure. Its first-load history observes
`ready` where the model requires `error`. Both existing properties now
declare ownership of the production functions they judge.
An isolated copy of the gap runner skips matcher capture outside an active
test. Suite-level assertions still execute and fail normally. This allowed
the four owners affected by `Digest already called` to pass the capture
baseline. The two baseline runs compared 7,674 tests with no changes in
captured results.
The focused segment report `e438cd4a73f8` judged 27 sites and rejected 25.
The two survivors both make the subscription track the controller's subset
promise. The subscriber and segment follow-up reports retain all 14 and 24 of
their respective earlier stable-key kills.

With tracking enabled, the ordinary keyed acquisition emits `loadingSubset`
before truncate. In a probe with an abort-ignoring original and an empty
synchronous replacement, both implementations return from truncate with the
original canceled and the replay pending. At the next receipt both are ready
with the replacement applied. Independent review found that the loading
handoff contract leaves the ordinary status transition unspecified. Both
mutation sites remain open.
After the direct subscription repair, enabling status tracking and dropping
the explicit tracking option both pass the reentrant replay probe. They
change when the ordinary loading callback runs. In all three variants the
aborted transport stays held, the replacement publishes before `ready`, and
the logical receipt fulfills on the replacement. The existing contract
leaves the ordinary callback timing unspecified.

The final implementation removes the controller's special suppression and
uses ordinary subscription status tracking. This is an implementation
simplification under the existing readiness and publication laws. The
controller still follows its own receipt, and canceled work still yields
authority to replay. The two suppression mutation sites leave the source.

The full Arca audit selects sites by changed-function range, including
`compileCollectionQuery`, `processFromClause`, and `processUnionAll` for the
routed include repair. The earlier compiler report covered 546 sites and
found 324 gaps under its selected campaigns. The current reports must account
for the surviving keys before the changed-function audit closes.

The subsequent compiler snapshot judged 676 sites at seed `2326`. It
recorded 523 kills, 84 survivors, 14 unreached sites, 53 crashes, and two
timeouts. Of these, 604 edits still match the current source by file,
operator, anchor, original text, and replacement text. Their earlier
outcomes include 484 kills, 70 survivors, eight unreached sites, 41 crashes,
and one timeout. Those outcomes precede the union and collation histories.
An unmatched anchor can mean a moved edit or removed code. It needs source
inspection before closure. The separate 187-site changed-statement audit
started with all 15 selected oracle files passing.

## Retired-key callback and namespaced union attribution

Laws 6, 9, and 16 give the latest demand authority over readiness and key
errors. The controlled controller property rejects an original acquisition
and admits a newer demand inside the retired key's error-clearing callback.
The driver checks whether the outer call reports a change, whether the
newer receipt still owns pending work, and whether repeating its keys starts
another acquisition. A second shape retains another failed key until the
newer response applies. Before the repair, the focused selection failed
eleven tests at the outer return comparison. The repair consults the
current key set between callbacks and releases the old segments without
replacing the current demand. The full temporal selection passed all
1,067 tests after the repair.

The boundary-only metadata law gives an implicit namespaced source union's
root to the output Collection. The separate nested source row retains source
attribution. Both branch orders on the preceding source attributed the
first namespaced root to its input Collection. The expanded virtual-field
owner failed at preload with eight failed tests and 1,694 passing neighbors.
The compiler now classifies the implicit source union as a namespaced
projection for attribution. The context, metadata and union selection
passed 2,105 tests with this repair.

## Canceled rejection and ordered progress checkpoints

The subscription replay owner rejects an ordinary acquisition from a
retired sync run and an obsolete replay acquisition from the current sync
run. Each rejects while the successor is held. The architecture's replay
law gives the obsolete attempt no decision. The trace records rows, status,
error events and whether the provider's rejection-description callback ran.
A current ordinary rejection invokes that callback and reports its error.
Both campaigns reached five constructed histories per state. The focused
selection passed 14 tests. Removing one rejection guard term failed only
its corresponding obsolete history. Replacing the conjunction with a
disjunction, or forcing the guard true, failed both stale histories at
`rejection` on that snapshot. The unexpected callback was visible even
though the downstream abort guard still suppressed the public error. The
driver uses direct core subscriptions and controlled provider responses.

The same-run snapshot histories also let a canceled transport reject with a
provider callback in its reason. The previous implementation described the
obsolete error even after its replacement had become public. The expanded
property failed nine tests at `obsolete` before the repair. In both direct
snapshot entry points, cleaning up from the result callback exposed a
separate error at the return checkpoint. The observation found
`loadingSubset` and a new loading event after cleanup retired the
acquisition. Both routes failed on unchanged production, with six failed
tests across the generated and constructed units. The request now carries
the acquisition that produced its result through the callback. Promise
observation checks that acquisition's run and signal before admitting status
or processing a rejection. Cleanup clears the old readiness participants,
so only an enrolled participant can restore readiness when it leaves.
Both campaigns reached five constructed histories per snapshot entry point.
In each generated unit, five histories drove a limited snapshot and three
drove an ordinary snapshot. The repaired selection passed all 402 lifecycle
tests and DB test typechecking. Capturing the post-callback acquisition and
current sync-run generation again failed six tests at `returned`. Letting
a canceled same-run promise reach rejection normalization failed nine
tests at `obsolete`. Skipping readiness participant removal failed eleven
tests at `settled`.

The neighboring ordered-loader oracle failed at the same progress check on
clean `d3aec600e` and the candidate. Seed `210789406`, path
`1357:0:0:1:1:4:6:11:11:13:14:12` and unit `random seed: generated` select
the trace in `ordered-loader.request-authority`. It ended with a hung
finite acquisition that still owned replay. The driver's drain stopped at
that held replay, then its synthetic ordinary pass incorrectly required the
loader to start repair. The driver now waits for the ordinary graph-pass cut
before judging progress. A second construction supersedes the hung
acquisition with a new truncate and tests that progress resumes after that
replay settles. Both constructions reached five histories in each campaign.
The exact replay and all 166 tests passed on unchanged production. Removing
the progress premise reproduced the original oracle failure. Suppressing
production ordering invalidation after reset failed the replacement history
at the progress comparison in both campaigns. The new histories drive the
controlled loader. Public `setWindow()` replay paths have separate coverage.

## Direct ordered includes and facade keys

The context-transport property uses three parents in two correlation groups.
Two parents share the child rows and project different context values. An
independent sort and slice computes each ordered include's rows and facade
entries at preload, after a parent context change, and after a child rank
change. The fixed and random generated campaigns reached all three declared
states, and each window-mode construction reached five histories per
campaign. The full context-transport suite passed 393 tests.

Removing the compiler's offset-only grouping condition applies the skip
across the combined relation. Both offset-only constructions fail at the
preload comparison. The bounded-offset control passes. Removing the direct
route's public-key transport exposes private context-dependent keys and
fails both generated campaigns and all four constructed units. The driver
uses controlled core Collections and compares all three public
materializations.

The includes work owner also holds the parent acquisition of a projected
`findOne` and records child provider demand before that parent replies.
It crosses one or two authored correlation values with an omitted offset,
and covers an explicit offset of zero. Only the single authored value
with an omitted offset can start child acquisition at the held-parent cut.
After the parent applies, the model checks the requested group and the
published children for each case. Both campaigns reached five constructed
histories per mode and reached each mode in the generated unit. The work
owner passed 119 tests. Inverting the single-value condition caused an
early request for both groups. Allowing the explicit offset caused an
early request before that parent was known. Each exact mutation failed
eight tests at the held request comparison.

The integrated subscription revision on `d3aec600e` passed 1,029 core,
311 Query, and 5,651 neighboring tests, plus both package typechecks.
The next snapshot added the `findOne` work property and kept production
the same. Its shipped DB bundle added 271 gzip and 307 brotli bytes.
The app scenario added 316 gzip and 203 brotli bytes. The replay and
compiler simplifications reduce their individual minified contributions.
Most growth comes from publication ownership and window retry handling
in the live-query builder.

## Reentry during release and rejection description

Under law 9, an obsolete demand change cannot retire a newer demand or
decide its replay. At the controller boundary, abort and unload callbacks
can admit a new demand during a request to empty the plan. Both generated
paths failed on the previous source at `returned` because the older caller
reported the plan empty while the new acquisition still owned its receipt.
The genuine-empty control passed. The controller now checks whether the
callback installed a new state and reports a completed retirement only if
the plan remains empty. The result no longer carries an unused readiness
field for an empty plan. Both campaigns reached the three constructed
states five times each. All 1,012 selected temporal and neighboring tests
passed. Returning an unconditional retirement failed both reentry paths.
Omitting the state deletion failed the genuine-empty control. The closest
public live-query probe confirmed that an adapter's nested source write
applies after the running graph pass. Its first-ready callback saw a
genuinely empty graph, so the controller trace establishes the
component boundary and makes no public preload defect claim.

In the direct subscription receiver, a new snapshot joins a held replay.
Its provider rejection describes itself by starting another truncate.
Both successor acquisitions are live and settle, yet the old rejection
previously supplied the verdict for their replay. The oracle compares the
old publication after rejection and after one successor answer, then the
replacement batch and replay receipt after both answers. The filtered and
limited snapshot constructions failed before repair. A generated filtered
replay uses seed `-924321897`, path `1:0:0:0:0`, unit
`random seed: generated` and property
`subscription-replay.reentrant-rejection`. Both active-failure controls
passed. The replay handler now checks failure authority again after
describing the rejection. Each of the four constructed states reached five
histories in both campaigns, and both generated units reached all four.
The replay owner passed 78 tests. Removing the second authority check failed
six tests at `after replay settlement` across both receiving paths.

## Admission, replay coverage, and compilation failures

The temporal owner now records the original call's admission disposition
when a starting acquisition is superseded. Calling that admission successful
failed four tests. A direct subscription that unsubscribes during acquisition
cannot acquire readiness or publish rows. The driver uses the subscription
returned by `subscribeChanges()` and confirms that it is the adapter's
subscription token. Skipping the failed-start guard rejected four tests at
`starting acquisition outcome`. The separate fault-injected property supplies
both contradictory pairings of snapshot return and result callback, with a
normal accepted replacement as the control. Accepting either signal alone
failed six tests and released established coverage. Both campaigns reached
five constructed histories per state. The adjacent selection passed 1,098
tests with these checks.

For a prior failed acquisition, the replay-coverage property drives the
subscription's actual verdict. Retrying the same keys after applied success
owes no new provider request. Failure clears the old error attribution but
leaves the keys retryable. A plan admitted inside the success callback still
owes its own applied settlement. The shared comparison rejected five exact
mutations, including treating both verdicts alike or marking the new plan's
held acquisition settled. It compares the distinct verdict, key-error
clearance, pending demand, applied keys and request ledger. Each state
reached five constructed histories in both campaigns. All three states also
appeared in each generated unit. Test typechecking and scoped ESLint passed.

The compiler's source-union route and static `findOne` check now compare
public failures as observations. Dropping parent-route construction failed
two source-union cases at `routed union construction`. Dropping named demand
keys failed eight cases at `query failure`. The unmodified compiler passed
393 context-transport and 119 includes-work tests, plus test typechecking.

The four-owner compiler re-audit completed 153 selected mutations. Its 59
law kills leave 52 survivors, 28 crashes, and 14 unreached sites in that
snapshot. The subsequent exact comparisons convert two crash variants into
law failures. An extra copy of the include select was removed because the
placeholder rewrite already copies the select path. The follow-up audit
includes the WHERE publication and functional projection owners and is
still needed to account for the remaining stable anchors.

The integrated production revision passed 1,046 core, 311 Query, 5,682
neighboring, 419 subscription lifecycle, and 526 source-health tests. Both
package typechecks, ESLint, changed-file oracle lint and `git diff --check`
passed. Later changes in this section extend the tests and evidence.

The subscription release-return property compares the direct call before
any promise continuation runs. Both generated histories release the only
retired owner and hold its raw provider promise. A peer that already applied
permits the replacement batch and ready notification on return. A peer that
still loads holds the publication. Both campaigns reached each construction
five times and reached both states in their arbitrary histories. All 89
replay-owner tests and test typechecking passed. Dropping the pending
participant's demand field failed four tests at `returned`. The next
microtask would have hidden the difference. Both held-peer controls passed.

The demand controller's release property also admits a third request while
the prior demand change replaces one nonempty key set with another. The
middle transport stays held and aborts. The latest one still owns its
receipt. Both campaigns reached the construction five times. Returning an
undefined retirement or reporting the superseded replacement as accepted
failed the same return comparison. The driver encodes the readiness receipt
as data, so a wrongly returned promise is an observed disposition.

The compiler now shares the nonempty-group test between projection and
HAVING. An authored empty group still preserves the implicit namespace.
With an explicit projection, functional HAVING filters each row and
functional SELECT remains available. The generated grouping and DISTINCT
histories also distinguish a routed scalar union from its branch wrappers
and distinguish an inherited route from a direct field named `undefined`.
The latest measured production bundle adds 229 gzip and 283 brotli bytes
for DB, and 306 gzip and 178 brotli bytes for the tree-shaken app, against
`d3aec600e`.

## DISTINCT over parent routes

Each parent evaluates the child query against its own relation. The
route-context law therefore gives every route its own DISTINCT
representative, even when another route has the same selected value. The
generated model recomputes scalar union results for one or two parents and
deduplicates each result with a set. Both branch values and whether they are
equal change between preload and a branch write. The two-route cases
distinguish separate correlation keys from the same key with different
captured parent context. The driver compares all three materializations
through a joined QueryRef.

The unchanged compiler failed 14 tests at preload. It discarded one
parent's equality representative. The repair uses the same route partition
for DISTINCT and top-K. Both campaigns reached five constructed histories
for each of the 12 states. All 53 focused units and 537 owner tests passed,
plus test typechecking. Restoring global deduplication failed 14 tests.
Partitioning only by correlation failed eight, including the shared-key
controls with different parent context. The plain union cases remain
separate controls. The fixture uses eager parent and child Collections.

## Demand admitted during reload and replay startup

The reload property requests a snapshot inside the new sync callback before
it returns a loader. Both a first-ever demand and demand alongside a retained
peer must acquire in the new sync run. The model compares the resumed request
and the settled caller receipt for fulfillment and rejection. It also records
host async errors and the retained publication. The unchanged runtime failed
10 tests at `resumed`. A snapshot commit during startup already resumed the
demands, so its two controls passed. A ready-to-ready reload now schedules
detached demand resumption on the current sync run after the callback returns.
Removing that scheduling failed the same 10 tests. Exact parked-token
removal and mandatory-signal mutations also failed at settlement in the
snapshot controls. Those controls issue a parked request without a caller
signal and retain the exact Error through replay and the caller's receipt.

The startup-release property makes an adapter call retire the previous held
demand from inside the new acquisition's startup. The model observes both
the callback and the return, before waiting on the new request. Before the
repair, six tests failed at `inside`. The old rows disappeared briefly and a
ready callback saw an empty result. Setup now holds the replay until the new
acquisition has enrolled. Both held and synchronous result histories use the
same comparison, and their keep-peer controls pass. Removing the setup hold
failed the same six tests. The combined subscription owner passed all 129
tests, with five constructed histories per state in each campaign.

The startup-cancellation property applies ARCHITECTURE's replay and source
cancellation laws to abort inside the adapter call. It compares direct
subscription batches, replay completion, and the rows seen on readiness
after each current peer settles. It covers both newly admitted and reacquired
loads, canceled held and synchronous covering acquisitions, an applied
covering acquisition, and two successor-truncate schedules. Both campaigns
reached 25 constructed histories per state across all seven states. Each
construction has a calibration that removes the recorded reach.

Runs v149 and v153 used this command from `packages/db`.

```bash
node ../../node_modules/vitest/vitest.mjs run \
  tests/collection-subscription-replay-oracle.property.test.ts \
  -t subscription-replay.startup-cancellation --maxWorkers=1 \
  --coverage.enabled=false --typecheck.enabled=false
```

Run v149 used production before the cancellation repair. Forty constructed units
and both generated units failed at `settled` across the four cancellation
states. Twenty calibrations could not establish a passing baseline, and the
applied covering and successor controls passed. Run v153 passed all 145
selected units. Run v154 removed the startup abort check or the current
attempt check separately. The first reproduced the cancellation failure. The
second let an old acquisition mark a demand unloaded in the successor, which
lost the successor's otherwise successful covering acquisition. Both
mutants failed at `settled`. The property judges one subscription and holds
the old transports through the deciding cut.

Two further startup-cancellation states abort a retained covering demand
before the replacement adapter is called. They cancel between truncate and
queued reacquisition or during the previous acquisition's unload. The peer's
rejection keeps the old rows public and rejects the replay with that Error.
On v160 the two states failed at `settled` in 20 comparison units, and 10
calibrations could not establish a baseline. The comparator also ran through
the general lifecycle command driver. The lifecycle model now distinguishes
a demand that owes no work from one with applied coverage. On v161 the
`subscription-lifecycle.replay-coverage` selector reported 17 failed and 28
passed units before the repair. Its distinguishing failure was `replay
coverage after settle`, and its applied control passed. The repair excludes
the skipped acquisition from coverage. The lifecycle selector passed on v163.

The parked-during-reload property also checks cancellation after handoff to a
physical acquisition. The caller's receipt rejects with `AbortError` whether
the physical acquisition has applied or is still held. After the peer rejects,
only the applied acquisition covers it. On v163 the post-applied histories
failed at `settled`. The combined startup and parked selection reported 17
failed and 231 passed units. The repair requires the aborting token to still
participate before it can invalidate coverage. On v164 all 248 startup and
parked units and all 45 lifecycle replay-coverage units passed. DB test
typechecking exited successfully.

### Pending replay ownership and deferred successors

The replay keeps one pending entry per logical demand in its current attempt.
Handoff replaces the parked wait before the provider starts. The caller's
signal still reaches the current acquisition, and the parked receipt still
waits for replay publication. Different demands keep separate entries even
when their provider promises are shared. The attempt fence applies to
settlement because an old and new acquisition can have the same demand key.

Detached resumption in the same sync run joins the existing attempt and takes
a setup hold. Cleanup and reload discard the earlier replay before detaching
owners. A failed first load blocks resumption in its sync run. Deferral admits
no provider work before it resumes. During synchronous loader installation,
the parked resumption is queued before the earliest rejection reaction from
reacquisition. A reentrant truncate also captures its displaced owners before
its rejection reactions execute. These paths leave no failed attempt to
rotate at detached resumption. The failed-only rotation was removed.

The joined restart oracle settles the newcomer while the retained peer is
held, then checks that the peer's outcome decides publication and the parked
caller. A separate construction commits a snapshot before parking and makes
the resumed loader release the last retained peer before returning its held
promise. This reaches resumption after the first setup has closed. The
`same-run-setup-hold` mutation disabled only the setup increment. The parked
oracle rejected it before the new acquisition settled.

A still-deferred direct subscription can retain published rows across
cleanup. The new sync callback commits an empty snapshot, parks a demand, and
commits the successor before either setup runs. Deferral keeps both snapshots
from acquiring demand, so the successor has no handoff that could delete the
old parked entry. Its own rows must publish with zero provider loads while
the original caller remains pending. An explicit resume then acquires the
matching row and fulfills the caller. The two states vary reuse of the old
row key and use five randomized constructions each in both campaigns.

Run v180 executed the following command from `packages/db`, before restoring
the reset of the pending set. It reported 32 failures, including the
publication violation at `deferred successor deferred`.

```bash
node ../../node_modules/vitest/vitest.mjs run \
  tests/collection-subscription-replay-oracle.property.test.ts \
  -t deferred-successor --maxWorkers=1 \
  --coverage.enabled=false --typecheck.enabled=false
```

Run v181 passed the replay and lifecycle selections. The five-file
subscription and replay suite passed all 1,560 tests, and DB test
typechecking exited successfully. Run v185 rejected the missing pending-set
reset, relaxed admission fence, missing same-run setup increment, and
coverage credit for a detached demand. The stale-settlement run removed
both the settlement and setup-loop attempt fences and was also rejected.
That combined result leaves isolated attribution for those two sites open.

The integrated production bundle for these changes and per-route DISTINCT
adds 313 gzip and 243 brotli bytes for DB. The tree-shaken app adds 361 gzip
and 213 brotli bytes against `d3aec600e`.

## Final admission and current-demand enforcement pass

This continuation keeps the accepted laws. The loading-event choice was an
implementation question: controller-managed acquisitions now use the source
subscription's ordinary loading events. Replay publication and receipt
settlement retain their existing authority. No event-suppression promise was
added.

The integrated candidate passed 1,046 core tests, 311 actual Query tests,
5,870 neighboring tests, 481 subscription lifecycle tests, and 526
source-health tests. Both package typechecks, scoped ESLint, changed-file
oracle lint, and the diff check passed. These counts describe the candidate
before the additional admission and demand-set changes below.

Two former compiler crashes are now semantic rejections by their owners.
Legal RIGHT/FULL joins can have an absent main source; their public preload
must still succeed. The alias-scope driver judges that outcome before reading
its source-role rows. Legal lexical include filters must also construct and
preload successfully; the context-transport owner judges those calls without
converting fixture or cleanup failures. Report `f21164220815`, seed `2326`,
rejected both optional-route-access and parent-filter-spread mutations at
those comparisons, with nine passing owner selections.

The generated compiler admission property now checks distinct and repeated
union aliases and empty source/result unions. The empty declarations are
fault-injected IR at the exported compiler boundary: the Collection builder
requires a first source before calling that compiler, so it cannot supply
this invariant witness. The ordinary builder still supplies the alias cases.
Repeated exported compilation also receives the DISTINCT set model through
an actual D2 graph, at initial drain and two source updates. It observes the
second returned pipeline without requiring cache identity or a compilation
count. Report `c46d32a91982` rejected all four selected mutations: a missing
cached result, either empty-union guard, and duplicate-alias admission. Its
owner selection passed 81 tests. These are admission and value claims, not
a new cache-performance law.

The zero-limit boundary exposed another real defect in the changed compiler.
An unordered `.limit(0).findOne()` or `.limit(1).findOne()` was rejected by
the ordinary window-order guard. The architecture already permits a fixed
unordered `findOne`; it keeps limit zero or one and rejects authored offsets.
Both generated forms failed admission before the repair. The compiler now
applies the order requirement to ordinary finite windows and to offsets,
while permitting the fixed `findOne` limit. The work owner additionally holds
an on-demand parent's answer and checks that a zero-limit `findOne` creates
no child demand. It leaves root acquisition timing unconstrained for that
empty window. Ordinary unordered limits and an unordered `findOne` offset
remain rejection controls.

The index-diagnostic grammar now includes an empty-string child field. An
explicit index is a passing control. Automatic indexing previously skipped
that legal field because it tested the name's truthiness. The unchanged
candidate failed the automatic-field state in both campaigns. The compiler
now distinguishes a missing path segment from an empty field name. Report
`b8d76826f937`, seed `2326`, passed all 138 work-owner tests and rejected both
the zero-limit-demand mutation and omission of automatic index creation.

The self-review also removed redundant machinery. `processSelect` already
compiles include values to placeholders, so the compiler no longer clones
and rewrites SELECT recursively for the same result. Functional-input
materialization consumes inherited include routing before the callback;
select-owned routes attach afterward. The obsolete middle routing-copy
branch was removed. Grouped SELECT rejects its own includes, so inherited
route state alone decides callback sanitation. Empty JOIN and parent-filter
arrays use their ordinary empty loops. The subscription finishes status
participation by deleting the token and calling the existing guarded idle
check, without another condition around that check.

Current demand keys now come from D2's distinct route relation. The adapter
keeps only its current key set; it no longer duplicates relation weights in
a JavaScript map or retains zero-weight entries hidden by a later filter.
The generated temporal receiver moves, removes, and reintroduces two parents
across three groups, with shared or distinct captured context. Its independent
parent snapshots require coverage of every current group and forbid an
acquisition disjoint from all current groups. They permit intersecting shared
coverage and partial shrink. Retained source rows do not stand in for an
acquisition lease. Report `c286e465fbf4` passed 37 property units and rejected
omission of current-key retirement. It observes rows and adapter unloads at
every settled parent mutation. It does not infer provider transport lifetime
from an abort signal.

The intermediate size measurement after removing the duplicated SELECT work
was +87 gzip/+68 brotli bytes for DB and +120 gzip/+106 brotli bytes for the
app scenario, against `d3aec600e`. The later distinct-operator simplification
and final integrated source still need their final measurement and ratchet
reconciliation. This entry does not claim that every surviving mutation is
closed or that the branch is ready for review.


## Final compiler and receiving comparison checks

The final self-review retains the accepted product laws. It adds enforcement
at previously unjudged observations rather than extending the product promise.
Fresh independent review was unavailable after the three reviewers' gateway
budget errors. The following follow-up is self-review with executed controls.

The compiler admission/DISTINCT owner now guarantees five fresh constructed
histories per state in each campaign. A WeakMap carries each construction's
required state into generated units as well as named construction units.
Missing-state calibrations reject omitted observations. Report `89e3c0fc2198`
(seed `2326`) rejects seven selected mutations across 282 admission/DISTINCT,
39 temporal, and 186 work units. Types and scoped lint pass for that snapshot.

The temporal route-demand owner distinguishes rows retained by a source from
current acquisition ownership. Report `74b7ff9683a8` rejects omission of demand
key retirement across 39 property units, with types and scoped lint passing.
The D2 distinct operator supplies numeric stable keys to the adapter. The
parent-route reducers still retain their original keys: replacing them directly
with distinct changed those keys and failed the receiving checks. That failed
simplification was reverted before verification.

`includes-work.static-predicate-acquisition` holds one eager parent and two
on-demand child candidates with the same correlation group. A static predicate
selects one candidate. Independent authored rows predict the child result and
one served row. Report `b1f125cfa569` passes 21 property units and rejects removal
of the child's exported source predicate. Both campaigns construct five
histories of the required state. Types and scoped lint pass.

`virtual-row-fields.functional-alias-attribution` compares direct-source and
new-record functional results under ordinary and `undefined` aliases, initially
and after a source write. Report `4e45171a6fe1` passes the full 1,771-test owner
and rejects treating every functional result as its source row. Types and
scoped lint pass. `aggregate.include-diagnostic` distinguishes direct aggregate
include rejection from earlier nested-include admission rejection, preserving
the named field/path. Report `e47998b6ce04` passes 86 tests and rejects loss of
the aggregate diagnostic's field. Types and scoped lint pass.

The callback-input receiver already recorded private symbols on a flat union's
selected HAVING context. Its errors were not transported as comparison verdicts.
The driver now judges unexpected rejection of a legal public preload and marks
its existing independent metadata mismatches at their comparison cuts. Original
failure objects remain attached, and cleanup errors remain separate. Report
`6b793def1004` passes all 4,908 baseline tests and rejects both the reversed
selected-context guard and omission of the cleaned selected context. Its end
lint found an import-order error, corrected afterward. The kills remain valid;
the integrated follow-up supplies the final lint result.

The exported CompilationResult promises alias-to-Collection bindings and
one-hop QueryRef remapping. `query.compiler-source-bindings` derives those
requirements from two authored declarations, through zero to two wrappers,
and checks required entries while allowing extra optimizer aliases. Each of
its three depth states has five randomized constructed histories in both
campaigns, with generated-builder obligations and missing-state calibrations.
Report `7031bb556f76` passes 54 units and rejects removal of either union branch
binding merge. Its end lint found a type-import annotation, corrected afterward.
The ordinary `test:oracles` command now includes the DISTINCT/admission owner.

The source diagnostic baseline also exposed the removed generic recovery
fallback's frozen code 147. The fallback was replaced by the replay's original
completion Error, so the catalog now retains code 147 and its old message as a
retired entry. It is excluded only from required active sites. Reusing it as an
active code fails the same exact-site comparison. No active diagnostic was
relaxed. Seven physical source mutations reject at `source-site catalog`:
functional build guard and code, and union build guard, development switch,
environment switch, code, and alias argument. Runtime mutation flags cannot
change the source text this oracle reads. That job's end typecheck encountered
an unrelated count-argument error in the new aggregate property, corrected
before its own passing audit. Final integrated diagnostics remain a separate
verification result below.

The compiler experiment removed union source-stream maps. Fresh review found
that join compilation also consumes their alias keys, so the claimed dead-code
justification was incorrect. The union witnesses below distinguish binding
semantics from graph stream storage. The ordering operators install their
callback synchronously, so the compiler publishes it after successful include
compilation without an optional guard.


## Union join namespaces and grouped routes

The live-query architecture's Identity and Route-context transport sections,
normative laws 1, 4 and 8, and the live-query guide's two forms of
`unionAll()` establish these comparisons. A named source union declares its
own aliases, including the inactive ones. A query-branch union publishes
the combined branch projections. Grouping inside an include keeps every
parent route and the captured values that distinguish it. The review added
three oracle properties under these existing laws.

`query.compiler-source-union-join-namespace` invokes exported `compileQuery`
with path-only `PropRef` operands in either equality order and a builder-bound
control. An independent join of plain inputs preserves both occurrences of
the matching ID and retracts one when its branch leaves. The comparison
checks compilation, initial graph drain and drain after the retraction.
Arca run v149 on base `d3aec600e` with the pre-repair worktree production
overlay reported 14 failed and 24 passed units. The first RED comparison
(campaign seed `2326`, path `0:0`, unit `path-only/0`) expected successful
compilation and received an unavailable-source error for `first`. The
builder-bound controls passed. The lexical join repair in run v151 passed
38 units. Its fixed and random generated units reported 8 and 5 path-only
histories, and 12 and 15 bound histories. Each campaign also ran five named
constructions of each form and the trace comparison rejected a missing
branch contribution. The extended grammar also selects each branch on its own.
A compiler that recognizes only the first namespace can otherwise accept
the combined operand and return both rows.

`includes-alias-shadowing.source-union-outer-join-absence` checks a RIGHT or
FULL join inside a public inline include. After preload, local removal and
restoration, a plain anchor relation predicts the local marker, peer marker
and captured ancestor marker for each parent. Renaming the ancestor alias
keeps these explicit results equivalent. Run v149 exercised the original
unmatched-anchor grammar before lexical join repair and reported 24 failed
and 45 passed units. The first RED comparison (campaign seed `2326`, path
`0:1`, unit `right with a shadowed alias/0` in that grammar) accepted the
query at preload and then found the ancestor marker in the absent local
field. The separately captured ancestor value and renamed controls held.
The extended grammar distinguishes an unmatched anchor from a matched peer
row whose sibling branch is inactive, and exercises a computed QueryRef
peer branch alongside a direct Collection. In run v152 the unmatched anchors
passed after the lexical join repair. Before branch alias masking, the new
shadowed inactive cases failed the `preload` row comparison in both
receivers. The direct Collection witness (campaign seed `2326`, path
`0:2`, unit `right with a shadowed alias and inactive branch from Collection/0`)
returned both the expected peer and the ancestor's marker in the absent local
field. This run reported 46 failed and 215 passed units. Run v153 passed the
261 focused units after branch alias masking. Both campaigns exercised five
named constructions for each of the sixteen declared states.

`aggregate.routed-union-grouping` joins and groups a public inline include
over either union form. Two parents share a group key and use different
captured bonuses. A third parent has its own group. The independent model
counts branch contributions by group and adds each parent's bonus. At preload
and after a branch deletion, the comparison checks every parent's exact
groups. Run v149 reported 13 failed and 24 passed units. The first RED
comparison (campaign seed `2326`, path `0:0:0`, unit `result union/0`)
observed empty groups for all three result-union parents at preload. The
source-union controls passed. The grouping path had treated a result union's
empty namespace marker as absence of a parent route. After route presence
became independent of alias spelling, run v152 passed 37 units. Its fixed
and random generated units reported 8 and 11 result-union histories,
respectively, and 12 and 9 source-union histories. Both campaigns also ran
five named constructions of each form. Run v153 reconfirmed that result.

Each property has an independent recomputation, an observable checkpoint, a
declared-state comparison for named and generated constructed histories, and
missing-state calibration. The models recompute from the fixture rows at
each cut. Runtime state transitions and third-party scheduling do not enter
these models. Cleanup uses the shared failure-preserving helpers. The
compiler receiver drives a D2 graph, and the two materialization receivers
use controlled Collections. These checks cover a single join and one inline
include, fixed finite numeric relations under generated keys and values,
and the named mutations. Arbitrary nested topology, ordered publication and
provider-specific scheduling remain outside these witnesses. Replay
selectors register all three generated properties.


## Whole-row lookup and compilation reuse

`includes-work.whole-row-index` applies the architecture's reference-equality
and applicable-index laws to a public inline include and a direct Collection
snapshot. Both must distinguish the stored child's published reference from
an equal-shaped copy. Planning may acquire a whole-row index if it can find
the public row. The fallback may report a scan, and its index advice must
give the caller a way to improve that lookup. The receiver crosses automatic,
explicit and absent BTree indexes with matching and distinct references. Its
provider evaluates the actual keyed request against the exact reference and
its copy, and reach also checks that the reference stays stable across reads.

The v146 pre-fix run failed the matching automatic and explicit histories at
`whole-row preload`. Both lookups received the published object reference and
returned no key. The scan and distinct-reference controls passed. The v149
run with the lookup guard alone rejected the newly installed BTree at
`whole-row index work`. The v152 run with both lookup and automatic creation
guarded produced 62 explicit violations at `whole-row index advice`, including
all 30 named constructions per campaign. The diagnostic still recommended
`collection.createIndex((row) => row.)` even though the row and work comparisons
already passed. Run v153 passed all 103 whole-row tests after the fallback
stopped recommending indexing for the root path. Each fixed and random
campaign reached every declared state in five constructions with five
histories each.
The neighboring `['']` control still expects a warning when its index is absent
and no advice when an applicable index exists. These observations cover one
eager parent, one on-demand child and the local BTree boundary.

Run v154 removed one guard at a time on the v153 source. Dropping the empty
path condition from `ensureIndexForField` brought back the unusable automatic
BTree and produced 22 violations at `whole-row index work`. Dropping the
same condition from `findIndexForField` brought back the explicit BTree false
negative and produced 12 violations at `whole-row preload`. Dropping it from
`warnUnoptimized` brought back the inapplicable recommendation and produced
62 violations at `whole-row index advice`.

The ordering receiver `index-suggestion.ordered-path-eligibility` distinguishes
an empty path from one containing the empty-string field name. It observes
automatic index enrollment during query construction, adapter request paths,
development advice and the public prefix at preload. A plain numeric sort
predicts the named-field result. The root-path case uses one object so the
model only needs membership at the first cut. The pre-fix v162 run reported
57 failed and 44 passed units. Whole-row histories advised creating an
inapplicable index, and the named empty-field history skipped automatic
indexing. Both comparisons passed in v164. The provider can serve a bounded
named-field prefix with or without a local index.

The ordering and correlation receivers also execute each manual registration
example against two plain rows. Their independent value models distinguish
ordinary, empty, escaped, literal dotted and nested field names. Literal
dotted and nested histories put different values at both paths so the other
valid selector fails the comparison. The ordering receiver's v167 run
reported 37 failures at `manual selector` before the formatter changed. The
empty selector produced malformed JavaScript, a dotted selector read the
nested decoy, and an escaped selector read the wrong field or failed to parse.
Run v169 confirmed the same semantic failures in the include receiver before
its diagnostic adopted the shared formatter. The include driver checks the
raw warning against the current child Collection before replacing that
fixture ID in the recorded trace. Both expanded receivers passed in v181, as
did `tsc -p packages/db/tsconfig.test.json --noEmit`.

Run v185 restored `row.${path.join('.')}` in `formatIndexSelector` and the
ordering receiver rejected it. In a separate variant, changing the bracket
encoder's empty join separator to `.` produced an invalid expression for a
two-segment path and the receiver rejected that variant too. These are
focused formatter mutations. The wider changed-function mutation audit is
recorded separately.

`query.distinct-projection-admission` applies the public DISTINCT contract and
the documented `QueryCache` reuse purpose. The receiver compares three
row-value observations with an independent set recomputation. For a functional
projection it also evaluates identical graph writes through one compilation
and through two compilations of the same IR with the same role and cache.
There must be positive projection work at initial delivery, and the repeated
graph may use at most the single graph's projection evaluations per write.
The v152 scratch controls passed the 70 baseline tests and passed with a
new forwarding operator on the cached pipeline. Forcing `if (cachedResult)`
to `if (false)` failed at `cache work` because both live copies evaluated
the original authored projection. Five constructions for each of the four
projection forms reach their declared state in both seed campaigns. The
comparison covers numeric projections on one eager input, after initial
delivery and two updates.

The focused commands run from `packages/db`. Targeted guard mutations run
separately from the pre-fix executions.

```sh
pnpm exec vitest run tests/query/includes-work-counter-oracle.test.ts \
  -t 'whole-row-index' --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
pnpm exec vitest run tests/query/distinct-collision-oracle.test.ts \
  -t 'query.distinct-projection-admission' --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
pnpm exec vitest run tests/index-suggestion-oracle.test.ts \
  -t 'ordered-path-eligibility' --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
pnpm exec vitest run tests/query/includes-work-counter-oracle.test.ts \
  -t 'correlation-index-diagnostic' --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
```

## Provider order admission and lexical routing

The `LoadSubsetOptions.orderBy` contract and the architecture's ordered
request, implicit collation, and lexical source identity laws govern the
provider boundary. A hint must refer to the receiving source's stored fields
and use the query's comparison options. A bounded query may acquire the complete
source and establish its result locally. Direct unbounded stored orders also
owe the exact demand observed by the Electric receiver, as established in #1797.

`index-suggestion.provider-order-refinement` drives live-query Collections
and Effects over cold on-demand sources. The adapter starts without installed
rows and applies the observed request to the authored dataset. The model sorts
the complete relation independently. It compares the Collection's ordered
result or the Effect's membership as well as the actual request fields,
collation, and bounds. `provider-order-source-routing` adds two cold sources
with different stored rank fields. Its model joins by authored key and sorts
the joined rows by the source that owns the order. Both receivers must expose
the same membership, and only the owning source may receive the hint.

In each campaign, fixed seed `2326` and random, the bounded-shape, provider
refinement, and routing properties each reached five histories through each
of five constructions for every declared state. They declare 10, 20, and 4
states respectively. Each campaign also drew 12 histories independently per
property.

On unchanged provider-order production, the cold comparison failed at
`provider order` in 82 units with virtual-field histories, 102 after adding
inherited collation, and 122 after adding whole-row order. The failing runs
retained 164, 174, and 184 passing units respectively. The completed
index-suggestion suite passed all 1,196 units. A separate control forced full
acquisition for bounded queries and suppressed ordinary order hints. All 577
selected bounded-shape, provider-refinement, and routing units passed. The
routing owner also passes on the pinned old helper. It rejects a mutation
that drops the new lexical-source guard in 22 units at `source hint routing`.

Seven isolated mutation runs each produced an oracle violation. They omit
the custom or virtual warning, admit whole-row or virtual order to a
provider, omit inherited collation from the hint, ignore the receiving
source's identity, or read a joined whole row from the root namespace. The
targeted runs used compiler SHA-256
`26e60de6833e6ad6f4c239e877d252854f2311c3e803a39711f146eabdc4dd2d`,
subscription-hint helper SHA-256
`6ce6bb6fc3f82ca122979bf638e2535010f3854cefa0e259c8a5c6fc5732026d`,
and oracle SHA-256
`332d59864eee5f49dcd81f313d6f129f8b5871139dc06b3e4ea4706017099674`.

The initial cold grammars cover one bounded row with an optional offset and
unbounded one- or two-source queries. Their collation comparison observes
the options delivered to a controlled adapter over numeric data.

An independent review found that the first version treated only one full
acquisition form as valid, used tied virtual pending flags, and omitted
conflicting source defaults. It also traced a missing boundary through
`followRef`: an unqualified field of a subquery was taken to be a stored
field even when `fn.select()` computed it. A callback can change a value
under the original name or expose it under a fresh name. Neither field
gives the provider authority to order the stored rows as projected rows.
Explicit references to a query's own lexical sources still resolve normally.

The extended cold grammar compares both functional projections through
bounded and unbounded Collection and Effect paths. The earlier compiler
passed the bounded paths and failed 42 unbounded comparisons at `provider
order`, including every constructed unbounded path in both campaigns. The
same pre-repair run passed 835 neighboring units. Stopping reference lookup
at the functional output left all 1,516 index-suggestion units green.
Restoring its old fallthrough brought back the provider-order violation.

The routed check now gives the root lexical order and the peer `en-US`
locale order for an implicit peer term, using `Z` and `a` to distinguish
the defaults. Resolving the hint from the peer's default fails at `source
hint routing`. Virtual key histories make the key decide local order as the
leading term or as the tie-breaker. Erasing the virtual term from local
evaluation fails at `cold order result`. Separate production controls widen
the finite prefix and remove its limit while keeping its stored order. Both
controls changed the adapter receipt and passed all 80 selected units.

Both cold owners bind a missing-reach calibration to every constructed
builder. The final fixed and random campaigns reach 28 provider refinement
states and six routing states through five histories per builder and five
builders per state. This second round pins the reference resolver at SHA-256
`a6ef17e3e5023e819aa7f7d50e42437fc499a214f6f45ac5998ed14900b7e8b4`
and the oracle at
`db94828b99715da5a187585e220cba9db9bfa565152e53fcc8930187dc964d3b`.

The renamed functional output directly replays with seed `2326`, path
`0:1:1:1`, and unit `random seed: projected functional renamed unbounded/collection/0`.
The replay fails once before the guard and passes once after it. A third
valid acquisition control starts the finite chain with a smaller first page.
The driver records that production entered this control and the complete
window is still correct at readiness. All 80 selected units pass.

The same review found a second projection boundary. A structured query can
expose `shown.entry.rank` while the inner source also has the alias `entry`.
The output field can compute a different rank. The old resolver skipped
the SELECT tree for nested paths and used the coincidentally named source.
On the prior compiler, all 20 constructed same-name units fail at `provider
order`; the renamed computed control passes. The resolver now walks the
output tree first and retains a selected reference's lexical binding when
appending a path over a projected row. Direct stored and whole-row projection
controls share the generated grammar and independent sort.

The integrated Arca run passes 2,627 units across the index, custom order,
lazy-target, and include-context receiving files. The index owner contributes
1,676 of those units. Restoring the former nested resolver fails the same 20
provider-order comparisons and leaves 130 selected neighboring units green.
That baseline and mutant use oracle SHA-256
`240fb5af35efb41247c3e76ad22078546ee1543ca6b489c8d5d48afd62d463ac`, with
the repaired resolver at
`bb50c7e11d5c1e1d48cbb53633f87dff25b7333e78ae094dd19583e3c57ef505`.
Scoped ESLint passes. The integrated typecheck reports failures in the
concurrent truncate-readiness oracle. The 460-site complete-function scan for
the earlier ordering snapshot passed its 4,988-unit baseline and remains open.
Its first reported survivor changed the described collation while leaving the
copyable index registration correct. The diagnostic check now compares both
and rejects `order-by.ts:M32` at `bounded order advice`. The first unreached
site omitted the aggregate owner from the scan. The existing aggregate
comparison rejects `M37` at `top compiles` and now declares `processOrderBy`
in its ownership.

The neighboring lazy-join owner distinguishes a transparent projection
spread from an unresolved field. With `{ ...user, posts: toArray(...) }`, a
join on the projected user ID requests only the key currently needed by its
parent. The first nested resolver requested both available keys. An IR-only
ablation recovered the keyed request with the scoped join plan intact.
The resolver now recognizes a single transparent spread. A later explicit
field replaces earlier output candidates. When a later spread may omit the
field and leave an earlier value visible, the resolver declines to assign
the output to one stored field. The cold-order grammar observes three SELECT
forms and records the spread and explicit field positions before crediting
their reach.

The spread-aware snapshot passes 3,233 units across the index, alias,
include-context, lazy target, and custom-order receivers. Restoring the
preceding resolver fails twice at the keyed join's first provider-work
comparison, which observes `[1, 2]` where the model owes `[1]`. Its source
SHA-256 is `e58de4802ccd35f8402dacc76272b8b5112c71a8107e6be26ef08a379e8a4343`.
Three oracle files pass the 3,202-unit baseline of the complete 98-site
`followRef` scan on that resolver. The scan remains in progress.

A second reference case resolves a peer field through a plain QueryRef. The
resolver returned the peer's source ID with the root Collection and created
the rank index on the root. The generated Collection and Effect receivers
reported 22 native violations before repair. Using the Collection from the
resolved source passed all 3,845 receiving units, and restoring the old pair
reproduced the failure. The public IR comparison also checks direct and
stacked references, implicit aliases, a copied record, an unbound descriptor,
and a result union with no single storage source. Consolidating the resolver
dispatch preserved its public argument positions and alias observation. The
complete pre-fanout resolver scan a599a6e98f02 killed all 74 sites across five
owners after its 4,018-unit baseline passed. The subsequent result-union
fanout has a separate current-function scan.

The ordered compiler's shared-source comparison compiles two actual views
over one lexical source. It sees both widths even with no rows and requires
full coverage when a residual filter or incompatible order makes a single
prefix insufficient. The wider first and wider second cases distinguish
both `dataNeeded` callbacks. The new check rejects the nine exact edits
M149, M150, M170–M172, and M177–M180. A functional filter and an unfiltered
LEFT JOIN reject M156 and M110. The neighboring window admission comparison
now observes construction failures for valid unordered `findOne`, grouped
includes, and computed window moves. It rejects M55, M71, M200, and M206 at
their readiness or window receipt checkpoints. Shared join normalization
removes the optional-chain site M112.

The shared-source grammar now moves both compiled windows by a generated
positive distance using their registered window callbacks. The independent
model retains the larger width and advances the encompassing source offset.
The 165-unit comparison passes. Replacing the offset update's nullish
coalescing with `&&` preserves the obsolete offset and fails 82 native
`shared order move` comparisons. The current compiler and helper census
`994a3f8ed572` passed all 4,530 baseline units in nine owners, then killed
213 of 214 compiler mutations and 14 of 24 helper mutations. The shared move
comparison closes the one compiler gap. The complete helper rerun
`6cc6386b7d73`, on the same production source with the strengthened
provider-refinement oracle, kills all 24 helper mutations. Both censuses use
seed `2326` and cover full function ranges. In combination, the checks reject
all 238 sites in the five selected production functions.

A bounded result union exposed an unsafe ordinary subscription limit. The
full join filtered out the first-ranked peer, but the adapter received the
window's width as its own limit and omitted an eligible match. In the
controlled probe both receivers published `[1]` after acquiring only the
unmatched peer. They published `[2]` when the adapter supplied the full
source. The generated source-routing campaign returned 16 native failures
on unchanged production. Ordinary subscriptions now carry valid order
terms while the ordered loader owns prefix bounds. The receiving run passed
all 5,815 units in six files. Restoring raw bounds caused 14 native result
violations on the same property.

The direct unbounded stored-order comparison rejects removing a hint even if
the local rows are correct. The existing Electric receiving regression makes
the difference public: two unlimited queries with the same predicate and
different orders send two snapshots. With current core selected through the
receiving test's Vite resolver, the baseline passes and a helper that returns
no hint sends only one snapshot. The revised core campaign passes all 1,293
selected units. Suppressing its order hints, admitting an unbounded computed
term, or admitting an unbounded nested stored path each fails 20 native
`provider order` comparisons in the targeted run. This evidence keeps the
bounded full-acquisition alternatives: neither receiver requires generic
projections or orders with local-only terms to reach the provider.

`electric.sdk-unlimited-order-demand` exercises the installed Electric SDK over
controlled HTTP. The shared exact-demand fingerprint distinguishes repeated
orders from changes to a stored field, direction, or null placement. A model
predicts the snapshot URL after three sequential live-query preloads or
Effect acquisitions. For each Effect, the driver forwards and awaits the actual
subset receipt issued at subscription. The subscription can be ready while
this receipt is pending. Seed `2326` and the random campaign each reach all
eight receiver and order-axis states in five constructed histories per state,
in addition to eight arbitrary histories per campaign. All 39 selected units
pass through the exact-source Vite alias, including the supplemental Electric
regression. Removing the helper's hint fails 18 native receiving comparisons
and reduces the supplemental test's two snapshots to one. Removing only the
Effect option fails 10 native comparisons at `completed demand 0`. Every
snapshot is empty. This receiving check judges the submitted order and reuse
of settled demand across the exercised queries.

```sh
cd packages/db
pnpm exec vitest run tests/index-suggestion-oracle.test.ts \
  --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
```

## Anchored mutation gaps: allowances rejected

The maintainer rejected all requested allowances on 2026-11-30. A gap closes
only with an oracle kill or removal of the judged source. The only possible
exception is a demonstrated TanStack/oracles defect, verified with the
maintainer. No such exception has been requested or established.

The earlier residual reports remain evidence of open gaps, not permission to
ignore them. Compiler report `7f5abbcf05cb` recorded eight survivors; report
`b93e4d7001ba` recorded the second parent-route threshold; subscription report
`91b6f331e7de` recorded two survivors. All used campaign seed `2326`.

| ID | Earlier anchored gap | Current work; closure still requires verified evidence |
| --- | --- | --- |
| C1 | Disable the compilation cache hit | A single-compilation control accounts for legitimate authored projection work per input write. The forwarding-adapter variant passes and the forced cache miss fails at `cache work`. |
| C2–C3 | Include zero-weight route contributions | Redundant sign tests removed after reviewing D2 retained-index support. Fresh mutation audit must verify the replacement reducers. |
| C4–C5 | Build an empty lazy-target demand pipeline | Compiler experiment removes the guard through a per-target loop. Review identified duplicated stateful work; sharing and unchanged-key retry are under examination. |
| C6 | Attempt whole-row automatic indexing | Matching published references reject the false negative for explicit and automatic BTree lookup. The same oracle rejects a useless automatic BTree and inapplicable fallback advice. Run v153 passes and v154 rejects separate removals of each of the three guards. |
| C7 | Accept zero-weight DISTINCT membership deltas | Unit membership test replaces the zero boundary. Fresh mutation audit must retain add/drop sensitivity. |
| C8 | Change containing-route congruence fields | Removed fields are redundant only if route-keyed inputs preserve every captured context. Fresh review and distinguishing histories are required; the earlier absence of a counterexample was no equivalence proof. |
| C9 | Remove the result-union empty alias sentinel | Neutral alias moved to its consuming boundary. Source-union alias keys have separate real consumers and need repair. Direct grouped result-union routing is also under investigation. |
| S1 | Omit replay acquisition's additional status token | Replay observes errors without a duplicate ordinary status participant. Ordinary source acquisitions use normal loading events. Fresh audit must judge the resulting error/status observers. |
| S2 | Mark a joined replay setup complete too early | Experimental Symbol attempt fencing removes setup bookkeeping. Fresh review found startup reentry histories that distinguish obsolete enrollment; generated witnesses are being added. A separate in-call cancellation witness challenges current production. |

These source experiments were made before the fresh distinguishing histories.
They are not retrospective oracle-first evidence. New production repairs wait
for the extended comparisons to fail on the current source. The cluster and
pull request remain incomplete while any in-scope gap is unresolved.

## Fresh repair sensitivity, 2026-12-01

Run v153 passed the seven focused comparisons: startup cancellation, whole-row
indexing, exported union joins, missing/inactive union namespaces, context-only
retry, routed union grouping, and DISTINCT/cache admission. Its typecheck and
lint found test-source issues, subsequently repaired; that run is not evidence
of clean static checks.

Run v154 restored eight plausible defects one at a time. Each reached an
`OracleViolation` in its owning comparison: startup cancellation ignored,
obsolete attempt admitted, unusable automatic root index created, explicit root
index used for exposed identity, misleading root index advice, missing lexical
join aliases, inactive union alias falling through to its ancestor, and grouped
result-union route omitted. All eight were rejected. Run v156 suppressed demand
notifications when the key set stayed equal; the context-retry comparison
rejected it at `held`. The healthy held control remains in the same property.
These are focused repair kills, not a substitute for reconciling the complete
changed-function mutation report.

Run v152's isolated cache controls accepted the baseline and a forwarding D2
adapter on a cache hit. Forcing a cache miss failed at `cache work`. The
comparison measures authored projection work per write against one compilation,
allowing a thin adapter without duplicated projection. It no longer promises
zero additional operator registrations.

## DISTINCT contribution congruence and grouped Collection keys

`query.distinct-contribution-congruence` enforces the architecture's
weighted-relation law against contradictory D2 input to exported
`compileQuery`. An ordered DISTINCT projection with an inline include first
establishes one row. The next batch adds a positive contributor under the same
key that differs in selected value, order, or outgoing correlation. The
independent model predicts an invariant failure at the changed graph drain
and zero emitted deltas. A congruent contributor may differ in unselected
data. An atomic replacement may change selected data when the same batch
retracts the old contributor. Those accepted neighbors use the same driver
and comparison.
Each campaign constructs five histories for each of the five declared
batches and checks the observed admission to the changed drain.

Arca run v172 rejected disabling normalization, inverting its aggregate
guard, omitting the whole signature, omitting selected value, and omitting
the order term. Omitting the explicit routing field survived. The compiled
selected record already carries the enumerable include route that its
value comparison observes. The redundant signature field was removed.
Run v181 passed the contribution oracle with the reduced signature, including
the history that changes outgoing correlation alone.

`group-result-key.reused-key` extends the grouped-key owner under the
existing contract that a live-query Collection publishes separate, stable
keys of the declared public type for its groups. The driver reads a reference
group's key from a prepared public Collection and inserts two source rows
whose group value is that exact string. The shared model predicts a reference
group and a string group, their counts where selected, and distinct valid
keys. Ordinary grouping, grouping with key-only DISTINCT, grouping with
aggregate DISTINCT, and a Collection-valued include use the same judgment.
The generated histories retain the receiving path during shrinking. A fixed
history for each path records the exact receiver independently of shrinking.
The model compares public key equality through trace-local tokens and keeps
published group tokens across source commits. Enumeration order is free.
The later commit adds a second reference with a different marker. Every
constructed history must publish that second group. Each campaign constructs
five histories for each of the four receiving paths. Constructor and preload
failures enter the same publication comparison at key discovery or preload.

The exact fixed facade history in v178 failed before the key repair at
`source commit in include facade`. The parent had already preloaded and
exposed its actual child Collection. Reusing the reference group's key as a
string caused two groups to reach the same public key and trip the facade's
congruence invariant. The ordinary grouped root failed as well. The repair
places the serialized reference key in the normalized group namespace.
String normalization escapes authored strings in that namespace. The
congruence guard remains active.

The repaired key encoding passed 99 units in v179. Three determinism units
found unordered iteration in the recorder, so the recorder now sorts by
independent group labels while preserving the recorded keys. Run v181 passed
the reused-key property. Restoring the old serialized reference key in
run v185 reported 45 failed and 32 passed units in the reused-key selection.
The ordinary grouped receiver reported a duplicate insertion at
`source commit in ordinary group` under the publication law.

The primary key comparison now enforces the architecture's primitive-key
promise for ordinary strings and numbers. Each campaign constructs five
histories that publish both keys together. The other key encodings retain
their existing type, uniqueness, and stability comparisons. Arca run v193
passed all 121 grouped-key units. Skipping the one-term key branch failed
21 units at `after preload` under the primitive-key law. An undefined
synthesized key failed 53 units at `key discovery` under the publication
law. Dropping the serialized reference identity from that key failed
41 units at the second reference commit under the same publication law.

The compound receiver adds a constant grouping term to the same independent
partition. Each campaign constructs five units for this receiver. In Arca v198c,
returning `undefined` instead of a compound key failed 14 units at `preload`.
Serializing `undefined` in place of the compound identity failed 14 at the
first `source commit in compound group`. The facade receiver also inspects
the namespace supplied by grouped `fn.having`. Injecting a compiler-owned
symbol failed 15 units at `grouped HAVING callback scope`. The scratch
baseline and the simplified implementation each passed all 2,536 tests
across six focused suites. The group compiler now uses one reserved encoding
for non-string and non-number single-group identities. This changes the
undocumented spelling of some synthetic keys. Grouped HAVING uses its fresh
callback scope directly. The projection-payload work comparison in v201b
also passed all ten units after this simplification.

`aggregate.exact-extrema` checks the Identity law that an exact extremum
must come from a currently contributing row. The model accepts either tied
member before a deletion and requires the surviving input afterward. The
driver observes the sign of zero or the Date's source row. It exercises stored
Date instances and values rebuilt by a public functional QueryRef. Each
campaign constructs five units for each of the nine combinations of `min`,
`max`, or both and signed zero, stored Dates, or rebuilt Dates. It compares
after preload, each deletion, and reinsertion. Arca v201b passed all 141
selected units. Omitting the exact input for `min` or `max` each failed 32
units at `after first deletion`. Omitting all exact inputs, replacing the
exact identities with `undefined`, or dropping the aggregate argument each
failed 93 there. Omitting contribution preparation failed 93 at
`after preload` through the same comparison. This property uses one group
and one aggregate argument with a tied pair. The wider aggregate oracle owns
numeric extrema and other select shapes.

Arca v202 passed 1,079 tests across six grouped and route suites. Dropping
public-key attachment failed 16 units at the facade's numeric key comparison.
Dropping route metadata failed 40 at the routed-union preload comparison.
The production result map reads route presence from the grouped record. It
retains the route's internal grouping key because unbounded ordering has one
support map across routes. The `aggregate.routed-union-grouping` oracle now
constructs five units per campaign for unbounded ordering in each union form,
in addition to its unordered controls. Omitting the route component passed
the original unordered-only comparison. The extended grammar failed 35 units
at preload in v203 and again after the branch-local type repair in v204.
Restoring the truthy alias check failed 24 units at preload in v203.

`group-result-key.representative` checks the exact Date instance supplied by
the current contributor with the smallest row key. Each campaign constructs
five units for both arrival orders. The source starts empty and each commit
adds a member, removes the smallest member, or restores it. V204 omitted the
exact representative identity and failed 23 units when the second member
committed or a contributor changed. The existing group reduction component
also records exceptions at compilation and graph-drain checkpoints. Its
strict selected-row comparison rejects an extra undefined field. V204
rejected forced SELECT admission without a SELECT, the implicit output loop
with an extra field, and a missing grouped HAVING scope. The three oracle
suites passed all 508 units on the clean snapshot.

The grouped-key receivers use controlled eager Collections. The only compound
receiver keeps the second grouping term constant. Deeper nesting, equal-shaped
references, and asynchronous provider schedules remain outside these cases.
The v194 census selected 172 mutations in the two grouped compiler functions
and reported 108 kills, 49 survivors, 14 crashes, and one unreached mutation.
It ran before the compound, callback-scope, and exact-extremum comparisons.

The v205 rerun found 130 kills and 24 live mutants across 154 sites, with
zero crashes. It predates the focused HAVING and work comparisons. V206
rejected an admitted nongrouped HAVING field in six units, missed group-field
substitution in three, and discarded selected-aggregate definitions in four.
The live-query guide now uses the same selected aggregate in HAVING, matching
the existing architecture rule. The public error classes distinguish the
two admission failures.

Independent review found that an equal-shaped copy could pass the opaque
group recorder and that a rebuilt Date retained from a deleted source row
could pass after reinsertion of that row key. V207 checks both distinctions
by recording input reference identity and fixture revision. The clean
snapshot passed 525 units. The copied reference failed 68 at preload and the
retained Date failed 33 after the second deletion. V208 additionally checks
that replacing a Date representative preserves the public group key. A key
that follows the representative's instance failed 24 units. The same run
failed both forced route-search sites in 50 units each, omitted wrapped
aggregate alias sequencing in seven, and lost the authored spread diagnostic
in 13 units for each affected decoder variant. The clean run passed 557
units and DB test typechecking.

V210b passed 717 units after adding missing-reach calibrations per constructed
builder. The grouped count work owner now compares the same root and include
paths through `oracleProperty`. It retains the four historical group sizes
and constructs generated size pairs for both paths. At campaign seed `2326`,
preparing exact min/max inputs for an ordinary count failed both old work
witnesses and 11 units in the converted owner. The old and new checks observe
the same iterator-step scaling law and public result counts.

An additional grouped-union probe found that an authored `$selected` field
was stripped from group-key inputs. With two distinct groups, the explicit
projection published one group with all six contributions. The implicit
projection also lost the two expected public keys. Removing the group-key
copy and deletion repaired explicit projection in scratch. The implicit
projection also needed to leave SELECT evaluation to grouping. The ordinary
bound-source `$selected` example passed before either change. V211b records
the narrow experiment. V213 reached the root comparison on unchanged
production. The explicit root history published `projected-a-0` with six
members in place of two groups with three members each. The implicit root
history published one synthesized undefined key in place of the two group
keys. The corresponding ordinary-column root controls passed. The direct
flat-union correlation used in that attempt stopped at include construction.
The follow-up driver correlates through a joined source with a bound field
and compares both include materializations through the same model.

V214 observed 38 failing units on the unchanged production snapshot. The
fixed-seed and random campaigns each entered every authored-field state at
the root, through an inline include, and through a Collection-valued include,
with explicit and implicit selection. At preload, calls returned the wrong
groups or public group keys. All 48 ordinary-column control units passed.
The repair lets GROUP BY read authored input fields directly and skips early
implicit projection when grouping supplies the output. The repaired scratch
snapshot passed 820 units over five suites. The full typecheck ran against an
older join fixture overlay and reported one join-signature diagnostic outside
this change.

V215 passed 3,320 tests before and after the grouped compiler simplifications.
The D2 key can be empty for a single uncorrelated group. Only actual routes
now build a route-specific stream key, with the existing encoding for active
routes. Exact-input preparation is installed when the compiler encounters
an extremum. A top-level aggregate keeps its authored alias. Only nested
aggregates need synthetic aliases. The HAVING iterators use the presence of
the clauses directly. These changes retain the established group law and
remove redundant representations and dispatches.

Independent scratch probes also confirmed two further namespace defects.
Selecting the authored `$selected` column outside the GROUP BY key resolved
instead of reporting `NonAggregateExpressionNotInGroupByError`. A grouped
projection reading a captured ancestor named `$selected` published scores
`1` and `1` instead of `10` and `21`. The ordinary ancestor produced both
correct scores. The structured group comparison exercises these cases through
named public receiving paths and separately checks captured HAVING.

## Current incomplete checks, 2026-12-01

The final focused snapshot v158 passed all seven property selections, including
whole-row and named-field diagnostic controls, and passed DB test typechecking
and the scoped lint command. Its `pnpm lint:changed` encountered pnpm's prompt
to reinstall the shared modules directories; that prompt was not approved.
Integrated v155 passed focused core/Query, both runtime suites and neighbors;
its earlier aggregate-oracle type error is fixed in the later v158 typecheck.
Remaining integrated checks need their final outcomes retained.

Size run v159 compared the current production with `d3aec600e`: DB gzip is
98 bytes smaller and brotli 65 bytes smaller; the app scenario is 42 gzip and
85 brotli bytes smaller. Test and contract growth is separate from those shipped
bundles.

The 118-site trim-delta audit v143 is not closed. It reports 11,226 unmutated
tests and 76 nondeterministic routes while building its baseline. No framework
bug has been demonstrated or granted an exception. Its remaining routing,
mutant verdicts, and the delta introduced by the latest repairs still require
reconciliation. Focused kills do not waive that work.

Whole-row order-by advice and the named-empty ordering field guard require a
separate receiving check after the shared index eligibility repair. Neither
concern is dismissed as pre-existing or counted as a closed limit. No PR exists
while these in-scope questions and mutation gaps remain open.

## Subscription selection and local ordered reads, 2026-12-01

This pass uses head `d3aec600e2ab62cc622a9dbeb0c4b3251e3a2a7f` plus the
reviewed working changes. The post-refactor subscription source SHA-256 is
`f7f873418060fc856e694d08642c3e6f1a7caef5963926f7332bd13939bbce1c`.
The change-events source SHA-256 is
`cecebcbb41a4d160de4b4b7e5e597213ec7487248f801d4b023146fbd94a2476`.

The local publication owner now generates six ordered snapshot paths:
automatic and explicit field indexes, a missing index, two order terms,
computed ordering, and a named empty field. Its independent array model
filters, sorts and limits six authored numeric rows. The optimized-only
return distinguishes an eligible index from fallback; source enumeration
after index warmup distinguishes a real indexed read from a correct full
scan. The two-term path has primary ties and a secondary order that changes
their selected prefix. Omitting the second term therefore changes rows.
The grammar varies direction, filtering, limit zero through seven or absent,
and the numeric base. It excludes an orderless limit, which the API rejects.
Removing the automatic, multi-term, computed or scan-observation axes loses
one of the distinct mutation witnesses below. Each construction retains its
own original reach obligation and has a missing-reach control.

The replay owner also generates prior full-state and prior explicit snapshot
selections followed by a failed replay. It compares the next full-state
request's return, adapter call count, retained rows and callback batches.
Dropping the saved `loadedInitialState` field failed five units at
`repeated full snapshot` before the production refactor. The unchanged
production baseline passed thirteen units. The whole `publicationState`
object-drop mutant still threw during asynchronous abandonment and is not
counted as an oracle kill. Source inspection found its `snapshotSent` member
was write-only. The refactor removes that tracking and its wrapper, retaining
the observable saved `loadedInitialState` as one scalar. The sticky
failed-attempt marker is now present only after a failure (`failed?: true`);
a successor clears it. Every failure judgment and retirement check remains.
This removes an unused false initializer without retiring the failure law.

The final four-owner subscription run passed 1,033 tests with fixed and fresh
random campaigns. Each local-order construction reached its named path five
times in each campaign; generated histories added 5/5/4/4/4/2 fixed-seed and
2/8/5/4/2/3 fresh-random histories across the six paths in the order listed
above. Each failed-selection construction reached its state five times;
the generated histories reached prior full/explicit selection 6/6 and 3/9.
All existing run budgets remain.

Exact edits from the older reports were then applied separately to the same
post-refactor source. Subscription M161, M336, M648 and M649 were rejected;
the local-order comparison rejected getOrderedKeys M142 through M147 and
M149. Dropping the retained scalar selection was rejected again. Disabling
the normalized-rejection cache was rejected at the raw Error identity
comparison: the event, `lastError` and completion must share one Error.
There were thirteen `OracleViolation` results, with no timeout or runtime
exception credited as a kill.

The first M161 report named only missing reach. A follow-up preserves the
existing public comparison before the reach check, so setup failure cannot
hide the primary mismatch. Its baseline passed 123 units. M161 then failed
sixteen at `resumed`: the model requires a pending caller and replay with
the incoming acquisition still active; the mutant fulfilled the caller,
canceled that acquisition, and had no remaining replay. Missing-state
calibrations continue to enforce reach separately.

Scoped source/oracle lint passed. The replay registry passed 124 checks; its
finite direct-replay check initially stopped at pnpm's noninteractive
dependency-install prompt. With dependency auto-verification disabled, that
same check passed. This was a setup failure, not a product or framework
failure. A complete changed-function audit is still running separately;
these focused results do not waive its remaining sites. Source startup,
automatic index construction, provider transfer, framework timing and
arbitrary callback composition remain outside the new local-read evidence.

The GREEN command, from `packages/db`, was:

```sh
node ../../node_modules/vitest/vitest.mjs run \
  tests/collection-subscription-reentrancy-oracle.test.ts \
  tests/collection-subscription-replay-oracle.property.test.ts \
  tests/collection-subscription-lifecycle-history-oracle.property.test.ts \
  tests/collection-subscription-lifecycle-publication-oracle.property.test.ts \
  --coverage.enabled=false --typecheck.enabled=false --maxWorkers=1
```

The saved-selection RED used the same replay owner with
`TANSTACK_DB_ORACLE_SEED=2326` and
`-t 'subscription-replay\.failed-full-selection'`, after removing only
`loadedInitialState: this.loadedInitialState` from the saved replay state.
The M161 follow-up uses `-t 'subscription-replay\.parked-during-reload'`
at that seed after removing only the joined setup increment. The local-order
variants use `-t 'subscription-lifecycle\.local-ordered-index'` in the
publication owner. Each unmodified selection passed first.

## Complete-function reconciliation and current repairs, 2026-12-01

The reconciliation now distinguishes complete function ranges from the changed
statements that several earlier runs selected. On overlay v186, 51 changed
outer functions contain 2,713 instrumented sites, including nested functions.
Across 77 task-owned report tables, 1,211 current stable keys have a recorded
kill, 163 have a recorded nonkill, 280 await the scheduled v187 campaign, and
1,059 have no exact record and are outside that campaign. These are audit
statuses, not 1,059 demonstrated production defects. The later repairs change
this inventory. The final source must be reconciled again. No allowance,
equivalence dismissal, or TanStack/oracles exception closes any of these sites.

Run root200 checks the seven remaining DISTINCT admission and congruence
mutations against compiler source SHA-256
`45ef95eebf3fa19341ed9453385890ab15a2dd30b762f1ff2f9b2d8addf5c4df`.
The unmutated `query.distinct-contribution-congruence` selection passes 85
units. Skipping normalization, inverting the aggregate guard, and omitting the
whole signature each produce 35 failures. Omitting selected value produces
24; omitting order, replacing its mapped array with undefined, and replacing
each evaluated order value with undefined each produce 13. Each has an
`OracleViolation` at the authored comparison. These results retain the
weighted-contribution law; no production change was needed for this pass.

The local ordered-snapshot receiver and replay receivers pass 462 units in
the clean r3 run. Eleven isolated edits are rejected at named comparisons:
four replay startup/enrollment/failure edits and seven single-term index
admission edits in `getOrderedKeys`. A later subscription cleanup removes the
write-only `snapshotSent` bookkeeping, saves `loadedInitialState` directly,
and represents a failed attempt with a positive marker. Its four-owner
baseline passes 1,033 units. The repeated unfiltered-snapshot comparison
rejects losing the saved initial-load fact. The first replay-join result failed
only a reach check and was not credited as an observable-law kill. The later
receiver checks modeled observations first and rejects that edit at `resumed`:
the caller fulfills with no loaded key and no replay while the model requires
a pending caller, the admitted key, and a pending replay. Reach remains enforced
separately.

The v192 diagnostic run passes all 37 frozen-message, site and documentation
checks after the selector fragments in the frozen hint catalog are updated.
Its lint run is not clean: it identifies import ordering and two unnecessary
optional accesses, and its isolated checkout lacks the comparison ref needed
by changed-file lint. These are check failures, not product counterexamples.
They remain subject to the final integrated static checks.

New receiving comparisons have also reached genuine current-source REDs:
accepted empty and inherited-property source names lose compiler bindings or
remapping; a named empty join field misses eager index creation; and an outer
bounded order over a computed QueryRef projection sends its projected name to
the raw provider. The last receiver fails through both a Collection and an
Effect. Each repair waits for its own unchanged-source receiving comparison.
The governing laws remain lexical source identity, exact query results,
applicable indexed work, and safe provider-prefix admission. Full-function
mutation coverage and final integrated verification remain incomplete.

## Compiler names and empty join paths, v192–v195

The accepted lexical identity law also applies to an empty source name and
names inherited by ordinary JavaScript objects. These are source names, not
SELECT output paths. The source-binding owner now varies `ordinary`, `''`,
`__proto__`, `constructor` and `toString` at a leaf or the outer QueryRef
wrapper. It keeps two source branches distinct and uses zero to two wrappers.
An independent Map records the authored declarations and one-hop remapping.
The exported compiler checks own bindings and accumulated weighted rows after
initial input and a same-key value replacement. The public builder receiver
checks the same row model after preload and that source update. Structured
references remain in both paths; functional projection does not hide the
empty-namespace case.

The LEFT join work owner crosses five field paths with automatic, explicit
and absent BTree indexes. Its paths are ordinary, empty, literal dotted,
escaped, and nested with an empty first segment. One parent moves through
matching, missing and revisited groups before a random suffix. A small and a
filler-expanded source owe identical rows and exact provider predicates.
Their later indexed read/delivery work must also agree. Initial index creation
is outside that work comparison. A deliberate traversal calibrates the read
meter, while absent-index controls retain the value and request comparisons.

- **Law and authority:** `CompilationResult` documents own source bindings
  and flattened remapping. Architecture Identity and alpha-renaming preserve
  accepted source names. Its work law and the eager-index remediation promise
  require an applicable index for the named equality field. A missing namespace
  still raises `EmptyReferencePathError`; `''` is a namespace.
- **Reach:** five fresh randomized constructions per name/depth/placement or
  path/index-mode cell preserve both broad twelve-history campaigns, seed
  `2326` and fresh random seeds. In v194 each of the fifty binding receiver
  states reached 25–28 histories in each campaign. The three depth states
  reached 128/257/252 histories in the fixed campaign and 129/255/253 in the
  random campaign. Every one of the fifteen work states reached 25–27, and
  every one of the fourteen admission states reached at least 25. The explicit
  missing-reference-path state reached 26 fixed and 25 random histories.
- **RED:** v190 had fixture errors and is not credited. The repaired v192
  fixtures typechecked and ran against unchanged v190 production. Bindings
  reported 74 failing and 192 passing units; work reported 23 failing and
  224 passing units. Seed `2326`, source-name path `0:0`, lost the own
  `__proto__` binding. The empty-alias trace rejected a structured source
  reference with `Reference path cannot be empty`. Work path
  `0:1:1:1:1:1:1` compared three examined rows with eleven after eight
  irrelevant rows were added. Exact rows and provider predicates passed
  before that work mismatch. After the first repairs, v193b typechecked and
  rejected the additional `__proto__` wrapper at seed `2326`, path `0:1`:
  its own flattened remapping was missing. The remapping map was still
  unchanged at that gate. The join receiver passed all 247 selected units.
- **GREEN:** v194 passed test typechecking, scoped ESLint (zero errors; nine
  existing shadowing warnings), and both complete oracle files: 1,728 units.
  The command was `vitest run tests/query/distinct-collision-oracle.test.ts
  tests/query/includes-work-counter-oracle.test.ts --maxWorkers=1
  --coverage.enabled=false --typecheck.enabled=false` from `packages/db`.
- **Mutants:** the separate reversions below all reached `OracleViolation`
  at their intended comparison. A nonzero exit alone was not counted.
- **Limits:** two eager source Collections, at most two QueryRef wrappers,
  numeric row payloads, the named aliases and paths, BTree equality reads,
  and the stated settled graph/Collection cuts. No real-provider transport,
  framework scheduling, arbitrary recursive plan, elapsed-time, or universal
  alias-support proof follows. The complete `compileRef` mutation census is
  still running; these focused results do not close its remaining sites.

| Separate v194 mutant | Failed units | First deciding checkpoint |
| --- | ---: | --- |
| Restore the plain source-binding map | 37 | exported compiler bindings |
| Restore the plain remapping map | 26 | exported compiler bindings |
| Restore the truthy innermost-alias test | 26 | exported compiler bindings |
| Restore the truthy join-field gate | 24 | indexed source work |
| Restore the truthy reference namespace test | 62 | compiler failure |
| Omit the missing-namespace guard | 13 | admission |

The production repair uses the existing null-prototype source record for both
alias dictionaries, tests absence with `undefined`, and enrolls a join's index
in its existing lazy-target loop. It adds no recovery state. The source-work
support signature now requests only the three Collection methods it observes;
its runtime counting is unchanged.

The v194 snapshot is based on `d3aec600e` plus the existing convergence edits.
Its overlay SHA-256 is
`237bd782dca6844d1ec45b056d6ba691f50ef4561838017bec4761e5d5790088`.
The exact reviewed source hashes are:

| File under `packages/db/` | SHA-256 |
| --- | --- |
| `src/query/compiler/index.ts` | `2359abd55c25fdf4a9f7f41ea51e2d2fc282c4d3c15eb0c0e604099900fa5848` |
| `src/query/compiler/joins.ts` | `238f3f9d4e77c01a7a80589c6da492bf7f04f36d125a9ad99084dd9deddbe1ab` |
| `src/query/compiler/evaluators.ts` | `541bcc58900757d3027fca82c7c1e061383ee55dc5d38fe55f28e2da1e59d0e4` |
| `tests/query/distinct-collision-oracle.test.ts` | `8b4a436421234fc1b89df595879695aa6af48272153c9e18a9daba3e040e2b58` |
| `tests/query/includes-work-counter-oracle.test.ts` | `2fb03a2950e28176f091ec428ae3b9a174935cd5fb41f29461c0a2d10289dbfb` |

The ORC review applies as follows. ORC-001/002 use the stated lexical/work
contracts, plain Map declarations and independent row filtering. ORC-003 keeps
the laws, grammar, two receivers and comparisons beside their code. ORC-004's
distinguishing axes are names, wrapper placement, source replacement,
unrelated fillers, match multiplicity and parent-key churn. The grammar
constructs every reported valid trace; an entirely missing reference namespace
is the nearby rejected boundary. ORC-005 checks raw weights and public rows
at the named cuts, with source rows already installed before provider success.
ORC-006 uses the six mutants and corrupted-row/work/reach calibrations.
ORC-007 retains fixed/random parity and captured seed/path/unit coordinates.
Run v196 replayed only the requested unit in each of three checks: source-map
seed `2326`/path `0:0`/unit `random seed: __proto__ depth 0/0`, join-index
seed `2326`/path `0:1:1:1:1:1:1`/unit `random seed: empty, automatic/0`, and
missing-namespace seed `2326`/path `0:1`/unit
`random seed: empty reference path/0`. Each reproduced one `OracleViolation`
at its original binding, work or admission checkpoint, with every other unit
skipped. ORC-008 does not apply to
these stateless expected-result computations. ORC-009 maps the model's names
to authored source declarations without copying compiler state. ORC-010 uses
the failure-preserving cleanup helper; injected cleanup failures are not a
claim of this extension. ORC-011's concrete shared-fault hypothesis was ordinary
object assignment losing `__proto__` on both sides; Map construction removes
that shared premise. ORC-012 is this source-pinned evidence and its explicit
pending census. ORC-013 distinguishes empty from absent namespaces and paths,
with matched/missing/revisited neighbors. ORC-014 adds no real-host or provider
handoff claim. ORC-015 enforces each fresh construction's states in generated
units and rejects missing-state observations. ORC-016 keeps all regressions and
calibrations in their shared law comparisons.

## Accepted ancestor admission and union shape metadata, 2026-12-01

The accepted Identity contract permits a joined `QueryRef` to read actual
ancestor route context. The bottom `joined-subquery-ancestor` owner previously
let a valid query's constructor/preload rejection escape as a driver crash.
It now models admission and recomputes the joined rows from plain relations at
preload and after probe removal/restoration. Its four former cells remain fixed
histories. Generated IDs, relation width, an absent probe, source mode and alias
shadowing vary the same public path. Source fixture setup and cleanup remain
outside the constructor/preload observation boundary.

Arca v5 passed all 78 ancestor units, the complete 1,803-unit virtual-field owner
and 85 selected union-order units. It passed DB test typechecking and scoped
ESLint. The fixed/random ancestor state counts were eager-renamed 28/31,
eager-shadowed 30/27, on-demand-renamed 30/32 and on-demand-shadowed 32/30.
Each state has five fresh constructed builders; fixed regressions do not count.
Changing the joined-source recursive call's `scopeValidated` argument from
`true` to `false` rejects its legal ancestor capture. v1 recorded 51 failed
units, including `OracleViolation` at `ancestor admission`. After the metadata
cleanup, v6 replayed campaign seed `2326`, path `0:0:0`, unit
`random seed: eager shadowed ancestor capture/0`: one test ran and failed at
that same comparison. The unchanged v6 ancestor selection passed 78 units.

The returned `isUnionFrom` flag duplicated the optimized FROM discriminator.
The cleanup removes its false/true return fields and both return-type entries,
then derives it once from the optimized IR. This is a representation cleanup;
its union and nonunion laws stay unchanged. The virtual-field source-union
owner and context-transport first-source ordering owner now record public
admission before comparing rows or order. Their old run budgets and builder
names remain. Each branch order has five fresh builders and its own
missing-state calibration. v5 reached left/right source-union order in 28/30
histories per campaign. Union-order source/result forms reached 53/55 fixed and
51/57 random histories. The complete virtual-field owner and selected union
ordering owner both passed before and after the scratch cleanup.

Deleting either discriminator from the new expression was tested separately.
Omitting `unionFrom` failed the source-union admission comparison. Omitting
`unionAll` failed the union admission comparison. Both report `OracleViolation`;
legacy neighboring runtime errors are not counted as those kills. The first
scratch attempt exposed those runtime errors without an admission verdict; it
was not closure evidence. Likewise, selecting only part of the virtual-field
file omitted an unrelated legacy `afterAll` reach premise, so the final runs
execute that complete owner. No framework bug or allowance is claimed.

The v5 source compiler SHA-256 was
`3e5e8caa879dca0a0db74f7fd5c69c55cf8cb044781cb39a658e509d5d370c5b`;
its scratch-trimmed source was
`d2477d297c3ce5d92c34d1ac014b196578a81d69f103c8e93d50424d9db4b47e`.
The base commit was `d3aec600e2ab62cc622a9dbeb0c4b3251e3a2a7f` and the v5 overlay
SHA-256 was `e31df3c3381e70cde793327d27839f3393c36bc97f551bdf2ed3b9a796e9cac2`.
Task-local scripts `db-replay-alias-admission-v5-1201.sh` and
`db-replay-alias-admission-v6-1201.sh` retain commands; Arca report directories
`db-replay-census-retry-results-1130/alias-admission-v5` and `alias-admission-v6`
retain logs. v6 scoped ESLint passed. Its integrated typecheck caught a separate
in-progress aggregate-select generic mismatch at line 2165; v6 is not a clean
integrated static-check result.

Self-review: ORC-001/002 retain the accepted Identity, attribution and collation
laws and independent relational/numeric predictions. ORC-003/009 keep the law,
grammar, public admission cut and comparison visible with glossary terms.
ORC-004/013 preserve the old histories, add bounded adjacent histories and use
the existing illegal sibling capture as the neighboring rejection control.
ORC-005/014 exercise actual public Collections over controlled local sources;
no real-provider, framework or browser transfer is claimed. ORC-006/007 have the
three named production mutations and checked direct replay above. ORC-008 is
inapplicable to these pure recomputations. ORC-010 keeps source setup and cleanup
failures distinct from recorded public admission; cleanup helpers attempt every
resource release. Cleanup fault injection is not part of these histories.
ORC-011 has no identified shared semantic-fault hypothesis requiring another
formulation. ORC-012 is this revision-anchored record. ORC-015 is enforced by
fresh builders and per-builder missing-state controls with measured reach above.
ORC-016 adds no ordinary test registrations or separate fixed expectations.
These results close the named admission/metadata distinctions, not the pending
full changed-function census.

The v6 changed-file oracle lint completed successfully (`node
scripts/agent-lint-feedback.mjs`, the command behind `pnpm lint:changed`). No
oracle run budget was lowered or removed. The integrated aggregate type error
above still requires its owning repair and a fresh integrated typecheck.

The final v6 compiler hash is
`a83d4480f2d252aecc54b1c1faeb8ad5c7fb9c3b5b129366e95085248dc7bf90`
(overlay `b4499a0a20c636d78cbd2dfb8680917bff0dac630ad347b38c38031e4ca8b2b4`).
Enumerating its new discriminator found exactly three instrumented sites:
`M120` (`||` to `&&`) and `M121`/`M122` (each `===` to `!==`). The isolated
`db-alias-discriminator-exact-v6-1201` job replayed each one in one test. All
three reached an `OracleViolation` at source-union or union admission. The
source, exact edits and logs remain in the v6 report directory.

## Runtime full-function inventory and graph admission, 2026-12-01

The runtime inventory distinguishes executable changes from erased type edits.
For `materialized-pipeline.ts`, the base revision `d3aec600e` and current source
produce byte-identical ESNext JavaScript with TypeScript comments removed:
SHA-256 `a653646584e25c9ba971fa0fb3cc626f6dbe9d16021ad1bc8898dfacf6160a72`.
The source hashes are `c8a16328d2e30c7a0620f8425b7d61e4f5960a3d438bd088fe16e731f73eea12`
and `87fff40a61d30bf32ac2fc417638b07ac7708539dfd72c3238223fdbc5af487d`.
Its two parameter-type changes and supporting type alias change no executable
function. The 45 instrumented sites in those functions are unchanged runtime
scope, not gaps granted an allowance.

The complete changed-function inventory for the builder, subscriber, and
demand controller has 733 sites at this snapshot. It carries 310 exact earlier
kill keys separately and schedules the other 423 for judgment. All ten owning
oracle files passed the first unmutated baseline: 4,487 units. Selection
reproducibility and the mutation phase remain in progress; this baseline is not
a closure claim.

`source-health.graph-admission` adds a component invariant witness. Its law
comes from AGENTS.md's fail-fast requirement and the architecture's active-run,
initial-readiness and publication contracts. The independent model uses the
presence of the two required collaborators, authored row data, and error 148's
frozen catalog entry. The controlled production driver preloads a real
Collection, removes each collaborator independently or together, and invokes
the graph-turn boundary. A separate healthy control retains both collaborators.
The driver records public preload rejection separately from the injected call;
source fixture construction and cleanup errors are not relabeled as verdicts.
Restoring references is fixture cleanup, not a promised recovery mechanism.

The isolated `graph-admission-r2-1201` run passed 245 selected units and scoped
ESLint. Every one of its 12 declared collaborator/environment cells reached 25
constructed histories in each fixed-seed and random campaign, through five
fresh builders per cell. Every builder has a bound missing-state calibration.
The same source hash, `007a92179f220f81cfae0e8527705defee221cd5e0275378d56b6edfb5255198`,
then received nine independent mutations, `collection-config-builder.ts:M484`
through `M492`. They force or remove the admission condition, change its boolean
operators, or corrupt development/production diagnostic selection. All nine
produce an `OracleViolation` at `preload admission` or `graph admission`.
A runtime crash, timeout, or setup failure is not credited. This is an oracle
repair with unchanged production; no original-production RED is asserted.
The package typecheck in that snapshot failed in other agents' concurrently
edited index and alias oracles, with no graph-admission diagnostic, so it is
not recorded as a clean integrated typecheck.

A fresh oracle-review of this extension found no blocking authority or
independence defect. It identified one scope distinction: an idle graph's
unchanged rows do not establish pending-input publication atomicity. The
opening prose and limits therefore claim only synchronous admission rejection,
the exact diagnostic, and preservation of existing public rows.

For this extension, ORC-001–005 are supplied by the cited law, frozen-message
model, finite fault/environment grammar, real preload, and named observations.
ORC-006 is the nine separate mutation comparisons. ORC-007 uses the normal
fixed and random campaigns and the existing direct replay interface. ORC-008
adds no state machine; ORC-009 explicitly names the missing-collaborator labels
as test faults. ORC-010 keeps the production call's failure separate from
fixture and cleanup failures; no cleanup-failure or shrink-preservation claim
is made beyond these histories. No plausible shared semantic fault requiring a
second formulation was identified under ORC-011. This source-hashed record
supplies ORC-012. Healthy, singly missing, and doubly missing controls distinguish
the conjunction and environment boundaries for ORC-013. ORC-014 remains limited
to controlled environments, with no real-browser claim. Per-builder obligations,
missing-state controls and measured counts supply ORC-015. The extension contains
only reusable laws, generated histories, the model, production driver and
comparison under `oracleProperty`, as ORC-016 requires. Existing run budgets
remain unchanged.

### Negative-limit receiving route

The first full runtime census survivor, builder `M173`, deletes
`validateLimit(options.limit)`. The selected window owners did not generate
negative limits. The pagination owner's existing limit-admission companion
already supplies the stronger independent judgment: the 2026-11-02 maintainer
decision requires synchronous `RangeError` before changing the window, rows,
demand, publications, or a pending operation's settlement. Its generated
histories cross six construction/startup/loading/settlement cuts, with negative
integer, fractional, tiny and infinite magnitudes and valid neighbors.

The repair adds literal `owns` metadata to both companion registrations; it
changes no law, model, grammar, comparison or budget. In the isolated
`db-replay-limit-owner-1201` run, the unchanged ready-negative campaign passes
eight registered units and scoped ESLint. On production source SHA-256
`007a92179f220f81cfae0e8527705defee221cd5e0275378d56b6edfb5255198`, the exact
`M173` deletion then produces `OracleViolation` from
`pagination.limit-admission-ready-negative` at `admission of limit -2`, inside
the synchronous `ready return` checkpoint. The mutant source SHA-256 is
`6b6d9f8644ff913439b969797524b91a5f05801c3bd36a2202f0379f3a094654`.
This closes the missing receiving route; it does not claim the rest of the
runtime census is complete. No production repair or original-production RED
is claimed for this metadata correction.

### Deterministic health identity observations

The compiler census excluded 76 source-health units because their passing
assertions captured wall-clock timestamps. Two focused captures of the same
request-error history each passed 48 assertions. Their rendered operands
differed only at the announcement comparison: the serialized health tree
contained `at` values 1796096914645 and 1796096916661. The production observation
and assertion agreed within each execution; the cross-execution hashes differed.
This is an oracle expression defect, not evidence of an oracle-framework bug.

The repair states the existing relations directly: announcements differ from
the preceding tree, an open failure keeps its timestamp, repeated reads keep
identity, and changed facts replace identity. Object comparisons and timestamp
comparisons use `Object.is`, the relation that `toBe` already checked. JSON
strings use inequality. No product law, expected value, history, declared state,
run budget, clock control, or production function changes. Two shadowed local
names were also removed after scoped lint reported them.

On oracle source SHA-256
`0a4e352904f92ee27fbd424144eca08ae80a9e12046d49f837dc13d82656e293`,
two full-file captures each pass 771 registered tests. Every matching test has
identical assertion hash, assertion count, recorded-observation hash, and
instrumented work count; no nondeterministic unit remains in this control.
Wrong-result controls still produce native violations at the original cuts:
a repeated announcement fails `watchRequestErrorAnnouncements:4416`, a changed
retained timestamp fails `watchRequestErrorAnnouncements:4427`, and a fresh
object on a stable read fails `runLazyHistory:6081`. Scoped ESLint reports no
errors or warnings. These experiments use seed 2326 and the existing production
driver. They do not replace the final source-pinned mutation campaign.

The law and authority remain ARCHITECTURE law 17 and the glossary's health tree
and failure entries (ORC-001). The independent model, production path, cuts and
prose remain in place (ORC-002–005). The three controls supply ORC-006. Campaigns,
model state, vocabulary, failure transport and the receiving boundary remain
unchanged (ORC-007–010, ORC-014–015). This mathematically identical reformulation
adds no shared semantic assumption requiring a second formulation (ORC-011).
This source-hashed entry records the repair and its limits (ORC-012); the
identity and timestamp distinctions remain exact (ORC-013). No ordinary test
or extra registration was added to the oracle (ORC-016). No production RED or
new generated reach is claimed for this observation-expression repair.

### An ordered dependency without a lazy field-demand plan

The existing `ordered-work.eager-joined-window` property now reaches a joined
source that has no lazy field-demand callback. Eager sources with a direct join
key still receive such a callback, so merely making the source eager did not
distinguish builder `M206`. The distinguishing query uses an indexed on-demand
root, an eager LEFT-joined marker source, an integer marker key plus zero in
the join, a WHERE expression reading both sources, and a later window move.
The computed joined operand preserves numeric matching but cannot form a
field-demand plan. The eager source already holds its complete rows.

The independent join/filter/sort/window judgment remains unchanged. An additive
record grammar keeps the new histories reconstructible and shrinkable; the old
mutation grammar remains in the same property. Five fresh constructed builders
carry their required state into generated histories through a WeakSet. Both
campaigns reach `eager joined source cross-alias window move` in 25 constructed
histories; the fixed-seed and reseeded generated units add 17 and 24 histories.
Five missing-reach controls reject an omitted generated construction witness.
The new comparison observes public `setWindow` admission at that call, before
the existing settled-row and publication comparisons.

On builder source SHA-256
`007a92179f220f81cfae0e8527705defee221cd5e0275378d56b6edfb5255198`,
the target property passes 25 registered tests. Removing the optional access in
`this.lazySourcesCallbacks[sourceId]?.plans` produces native violations at
`eager cross-alias window admission` in both campaigns. The exact mutant source
SHA-256 is `d7a99cf76d60fa7f7ebb8caddd5a2f8df535cf0e8759a645dc24122a8ae9f3e9`.
The full ordered-work owner then passes all 1,016 tests. Scoped TypeScript and
ESLint checks pass without diagnostics. Oracle source SHA-256 is
`b14158b40baacb4cd7860e88e1902115f1783cd5d88f884efcdfb7dc51122a8f`;
its model/grammar companion is
`617aeb9df972b5e38b32c3637c6fc9b2091acf3d86f8318be2f7b5125fc6fbe5`.

The law remains the architecture's ordered-window and atomic-publication
contract. No production repair or original-production RED is claimed. This
closes an enforcement path: a valid missing callback must not reject a window
move. The new branch covers finite integer keys, both directions, marker/link
fixtures and bounded moves through real Collections. It adds no claim about
arbitrary computed expressions, provider execution or framework scheduling.
Existing budgets and the shared independent model remain unchanged.

## Captured result-namespace spelling and reference paths, v201–v214

This extension retains normative law 1 and the Identity/Route-context transport
contracts in `packages/db/src/query/live/ARCHITECTURE.md`. A captured source
keeps its binding when its accepted alias is `$selected`. The unbound
`$selected` supplied after SELECT instead reads that query's projected result,
as documented under Ordering by SELECT Fields in `live-queries.md`. These are
two legal references with one spelling; no alias reservation is introduced.

The independent binding model sorts generated numeric source facts. Its two
parents share child rows but require opposite orders. The grammar crosses two
aliases, shallow/deep paths, and six placements: local order, direct ancestor,
QueryRef ancestor, grandparent inside a nested include, joined QueryRef includes
with alias shadowing, and unbound projected-result order. It compares public
rows at preload, after the first parent's rank/direction changes, and after a
child rank changes. All three include materializations receive the same model.
The parent update is essential: a wrong unbound-result evaluator can initially
tie in the right order, then fail when that update reverses the required order.

A separate property in the existing evaluator owner constructs nested records
around a known terminal. The expected terminal requires no traversal and uses
no production helper. It covers ordinary, empty, and unbound `$selected`
namespaces; whole, single-field, and deep paths; absent/null source values;
and deep null/undefined terminals. Empty, dotted and inherited-name segments
remain literal path segments. The established ref-compilation tests supply the
compatibility authority for nullish navigation. Binding transport remains the
context owner's judgment.

The first corrected pre-repair run, v201, passed test typechecking and failed
46 binding units at the public comparison while 684 selected units passed.
The smallest local-order witness uses two parents with ranks 0 and 1, captures
the source before SELECT, projects only its ID/negative marker, then orders by
the captured rank. The ordinary alias returns descending IDs; `$selected`
returns their insertion order. Ancestor references likewise lose their values.
Earlier v198–v200 fixture/type diagnostics are not credited as the RED gate.

The repair merges the duplicate `$selected` reference traversal with ordinary
reference navigation, so bound parent projections are honored. It removes the
redundant explicit-alias setup, whole-source special case and undefined-source
guard. A local source named `$selected` retains its source value in one private
namespace symbol before SELECT writes its result. Bound refs read that value;
unbound refs read the projected result. Ordinary source names allocate no slot.
The symbol participates in existing callback/private-state stripping.

v202 passed test typechecking, scoped ESLint and all four full owners: 3,023
units. Its first discovery mutant survived. The direct ancestor grammar did
not depend on `collectExternalRefsFromQuery`; a QueryRef neighbor in v207 also
passed the old discovery rule. The discovery line was restored to its old rule
while the grammar gained a grandparent dependency inside a nested include.
v208 then passed typechecking and failed 23 units at preload: grandchildren
showed `direction: undefined` and the wrong order for the parent requiring -1.
Only after that RED was the discovery exclusion restricted to unbound refs.
The later joined QueryRef cell preserves include descriptors and captured
bindings across a genuinely shadowed joined-source spelling.

The join-binding owner also gained path-only undeclared namespaces on each
operand side and an empty declared namespace. v204 found the undeclared-name
RED; v206 additionally found the empty-name RED, with typechecking passing and
38 failing versus 93 passing selected units. A declared reference could hide
an undeclared one in a computed operand, while a truthiness gate rejected the
empty alias. The repair moves the existing source-mismatch guard before the
accepted operand branches, includes unknown roles in that guard, and checks
alias presence with `!== undefined`. A later unknown-role check was redundant
after this admission guard and was removed. The processed-source alias mismatch
check was also removed: every successful `processSource` branch returns the
input declaration's alias. No collaborator can supply another alias there.
Missing main/joined Collection collaborators and an unsupported join type are
separate invariant histories. Their expected rejection uses catalog-specific
error classes. The first fault fixture incorrectly treated the missing-
Collection error as a `JoinError`; its corrected judgment recognizes
`JoinCollectionNotFoundError`, a `QueryCompilationError`. No production repair
was made for that fixture mistake.

v212 is the integrated GREEN snapshot. Test typechecking and scoped ESLint
passed. The four full owners passed 3,325 units; six adjacent ordinary join,
subquery, builder and evaluator suites passed another 310. Five fresh builders
per declared cell enforce construction obligations and carry their required
state through generated units. Both campaigns reached every captured-binding
state 25–27 times, every reference-path state 25–29/25–28 times, and every
join-binding state 25–30/25–29 times (fixed/random). Missing-state calibrations
use the same driver/model/check. Existing run budgets were preserved.

Twelve separate v213 mutants reached `OracleViolation`, rather than receiving
credit for an uncaught runtime failure: losing the saved source, skipping bound
`$selected` discovery, confusing the unbound result with that source, dropping
deep-null propagation, ignoring lexical binding IDs in join roles, losing a
joined source's include descriptor list or include value, omitting either
Collection guard, omitting join-type admission, losing the unknown-role marker,
and restoring the truthy empty-alias test. The comparisons name preload,
parent update, query failure, evaluation returned, or compilation as appropriate.
An older shrink path no longer selected an execution after the grammar grew;
its green replay is not replay evidence. v214 uses coordinates captured from
v213's final grammar instead; its outcome is recorded separately below.

The v212 overlay SHA-256 is
`f7488df671d218ae509f2c6760575d42994da55aee9b4de7ac7c58159661dbf7`.
Within that immutable archive, compiler/evaluators is
`1c7a682cba3b52afa7ef5e6b7130de84fe1ded7741b0403ba07e1771cba79b75`,
compiler/joins is
`e6d81256c20024c5c71b5fa65a1e520232d939a41a9e5a5dccef427a9e38cf71`,
builder/index is
`e6b10ab429e457afc0d7587153ea9e651d252ba5a5c911f4ab0af3252cc60c5d`,
the context oracle is
`b812f2e59d96ccd213f9e1c87552808bfbbc9c794b93207a615b7ae241429f48`,
the evaluator oracle is
`b8af0307921baed49cfd71ef4979a31ac85b09db18eb32326b8f0316bd5961b2`,
and the compiler/DISTINCT owner is
`f281504eb851a95a60f1ef822f3524ce20c0ba521edc5913cbfbbcdde639b0ce`.
Arca reports live under
`db-replay-census-retry-results-1130/final-query-v{201,206,208,212,213,214}-*`.
The task-local numbered scripts retain the exact commands and isolated checkout
paths. No active mutation checkout was refreshed.

Self-review: ORC-001/002 use the cited lexical-binding, result-namespace and
reference contracts with independent numeric/constructive models.
ORC-003/009 keep the law, model, grammar, production receiver and comparison
visible with shared vocabulary. ORC-004/013 reconstruct the captured source,
grandparent and undeclared-operand witnesses, distinguish shallow/deep and
source/result neighbors, vary IDs/ranks/widths, and reject undeclared namespace
and collaborator faults. ORC-005 uses real public Collections and exported
compiler/evaluator receivers at the named observations. No missing source-fact
hypothesis remains at these eager checkpoints. ORC-006 is the twelve separate
mutation comparisons. ORC-007 uses identical fixed/random campaigns and the
existing direct seed/path interface; current direct replay outcomes remain
separate evidence. ORC-008 is inapplicable to stateless recomputation.
ORC-010 uses shared cleanup that retains primary and cleanup diagnostics;
source fixture setup stays outside the recorded query-failure cut. No cleanup
fault-injection claim is made. ORC-011 has no identified shared semantic fault
requiring another model; ordinary aliases and unbound result refs are the
independent neighboring predictions. ORC-012 is this source-hashed record.
ORC-014 is bounded to eager controlled core sources, with no provider,
framework or real-browser transfer claim. ORC-015 has fresh constructed
histories, generated-output obligations and missing-state controls for every
cell. ORC-016 adds no ordinary registrations or separate fixed expectations.

The complete changed-function gap ratchet is still open. v195 judged all 65
old `compileRef` sites: 48 killed, 12 survived, four unreached and one crashed.
The simplification leaves 35 sites in that function. v203 selects all 35 plus
67 sites in `collectExternalRefsFromQuery`, with all 21 owner files passing
and no nondeterministic routes in its two unmutated contexts. v197 selects all
193 sites in the earlier processSource/processJoins/registerLazyDemandPlan
snapshot. Its remaining window/lazy-planning and source-boundary findings still
need judgment or repair; the newer join-role repair additionally changes
`analyzeJoinExpressions`. Focused GREENs and semantic kills grant no allowance
for those remaining sites. Production byte comparison is coordinated centrally.

v214 direct replays each ran exactly one requested unit and reproduced its
`OracleViolation`: saved-source retention at preload, captured discovery at
preload, deep-null propagation at evaluation return, and undeclared join-role
admission at compilation. All other units were skipped. The seed is 2326;
`*-coordinates.txt` in `final-query-v214-replays` retains each current unit name
and shrink path. This supersedes the obsolete-path attempt noted above.


## Subscription readiness and replacement follow-up, 2026-12-01

The complete `getOrderedKeys` census at source SHA-256
`98083bdbb4c12581b5668688127a75cc541d844ac9a4d5c344ab97cd30f94cb2`
judged all 45 current sites: 45 killed, zero gaps. The owning publication
suite passed 194 baseline units. Report `3ea414660ffe`, retained under
`db-replay-ordered-complete-results-1201-r2/results`, records the exact edits.
The seventh local-order construction uses an exported `BTreeIndex` subclass
whose `takeFromStart` accepts only a true boolean predicate. This legitimate
receiving index distinguishes `whereFilter?.(value) ?? true` from the surviving
`&&` mutation that the built-in index's undefined fallback concealed. Its
constructed history forces an ascending unfiltered limited read while keeping
the row base randomized. No equivalent-mutant allowance is used.

The readiness law is the shared lifecycle grammar's queued/active-work rule:
source status, subscription status and parked callers are separate judgments.
The readiness driver records each separately, together with current adapter
calls and status inside adapter entry. Its five states cross failed startup,
the legal transient before sync returns its required loader, ready held work,
failed startup followed by a new run, and deferred resumption. The first draft
instead omitted a required returned on-demand loader; its configuration error
was a fixture failure, not production RED. The corrected r2 baseline passed
25 units. Deleting the failed-source guard's readiness restoration failed
8 units at `queued`; deleting resumption's loading transition failed 5 there.
The expanded r5 selection passed 88 units and rejects the latter mutation in
19 units through readiness and callback-retirement observations together.

Replacement intent has two authorities: `requestSnapshot`'s documented
already-loaded return, and the exported publication control's documented
`retired` parameter, which means reload retirement without a truncate. Its
empty eager/deferred snapshots and acquired truncate/reload histories vary
reset and repeated-request counts. Wrong default retirement fails 4 units;
deleting the no-demand snapshot reset fails 8, both at `replacement admission`.
Failed-selection histories now also hold a successful successor after the
failure. Its completion must be fresh and pending, then fulfill with its own
work. Forcing the completion-rearm condition false fails 8 units at
`successor held`. The source is unchanged for these oracle repairs; no
original-production RED is asserted. Each of the five readiness, four intent,
four failed-selection, and four resumption-action constructions reached its
state five times in each fixed and random campaign. Every construction has
a bound missing-state calibration. Existing run budgets were preserved.

The status-reentry owner resumes a deferred filtered demand on a ready source.
A loading callback retains it or synchronously unsubscribes, cleans up the run,
or releases the demand. Retired demand starts zero adapter calls and rejects
its caller as `AbortError`; the retained control starts one held acquisition
and fulfills only after it resolves. This is the existing ownership law,
not a post-unsubscribe status promise. Both original and outer-guard-deleted
sources pass the 67-unit r4 selection. The duplicate outer guard was removed:
the acquisition helper still checks attempt, run and demand ownership before
creating or invoking a new acquisition. No retired work is permitted.

The r4 and r5 scripts and exact edit logs remain under
`db-replay-readiness-results-1201-r4` and
`db-replay-readiness-results-1201-r5`. r5's package test TypeScript check passed.
Scoped lint reported only the shadowed fixture variable subsequently renamed.
The wider subscription changed-function census remains active, and these
focused results do not close that pending inventory. No allowance is claimed.


The acquisition cancellation representation follow-up uses subscription
SHA-256 `a11feecb8f1d21502d26b6361662dbb3f92b250a7b60ca4c0eee6719f492aaa2`.
A pre-settlement abort now marks its physical acquisition record, rather than
placing the demand in an attempt-wide `unloaded` Set. A fresh acquisition has
no marker, and an old listener captures its old record. This removes the Set,
its constructor and the successor reset (the former M182 site); no cancellation
or coverage judgment is retired. The startup-cancellation grammar adds abort
after a covering adapter returns its held promise, beside abort during startup
and synchronous applied controls. These histories still use the independent
coverage/publication model.

New histories passed 333 units against the original full-audit subscription
source before the representation change. The current eight-owner suite passed
2,837 units. Exact mutations deleting the startup marker, deleting the later
abort-listener marker, allowing unloaded coverage, and forbidding valid coverage
failed 32, 17, 47, and 32 units respectively, all `OracleViolation` at `settled`.
The completion-rearm mutation still failed 8 at `successor held`. The first full
baseline capture exhausted Node's default 1 MiB output buffer on source-health
warnings; it was rerun in the same scratch with a 64 MiB capture limit and is not
counted as product RED. The commands and logs are retained in
`db-replay-readiness-results-1201-r6`, with the completed command script
`db-replay-readiness-1201-r6-resume.sh`.

The next replay-announcement projection keeps notification multiplicity outside
its judgment because the exported collaborator contract does not specify it.
It observes presence, each announced promise's identity against the current
pending completion, the pending barrier inside publication start, the replay
cause, acquisition count, and held/fulfilled completion. Retain,
unsubscribe, release, successor, and cleanup-without-ready controls passed
10 generated campaign units in r8. The state-retirement guard deletion fails
6 units; removing announcement, publication delegation, its pending flag, or
publication start each fails 4 at `held`. Forcing the attempt-only announcement
condition true remains under investigation; unconstrained callback counts are
not promoted to authority to kill it.

The retained default-truncate cleanup history exposed a distinct state tail
failure: cleanup during subscription loading ends the run before the already
accepted truncate commit's automatic-ready tail. That tail tries to transition
`cleaned-up` to `ready`. The driver records the commit action's exception as an
observation; the full r8 property fails 4 units at `held`. The no-ready control
isolates the subscription announcement without deleting this counterexample.
`db-replay-readiness-results-1201-r8/baseline-all.log` retains the RED trace.
The Collection state owner is repairing it; the branch is not ready while this
counterexample and the complete subscription inventory remain open.

## Independent grouped observations and DISTINCT signed support, 2026-12-01

A fresh review attacked the grouped recorders rather than adding more ordinary
rows. Copying each opaque group value into a distinct equal-shaped object
passed the former reused-key comparison. Changing Date public group keys to
runtime-reference identity also passed the former grouped comparisons, despite
378 observed key changes across the Date representative histories. These were
recorder gaps: exact output references and stable public key equality were owed
by the architecture's identity contract.

The repaired grouped owner passes 193 reused-key and representative units.
Repeating the copied-reference observation now fails `group-result-key.reused-key`
at `preload`, under the owed-group/count comparison. The Date key mutant fails
`group-result-key.representative` at `smallest member deleted`, under the stable
key comparison. Tokens identify actual source references and trace-local public
key equality; they impose no key-encoding spelling. Separate positive controls
run the equal-direct bounded-order history and stored-bounded provider-order
history with seed 2326, both unchanged and with full-source acquisition forced.
All four pass. Full acquisition is permitted by the provider-refinement contract;
the bounded-order comparison now checks the authored order without inventing a
mandatory prefix-transfer cost.

The DISTINCT contribution owner now distinguishes signed incoming changes from
retained cumulative support. A negative delta retracts the same contribution.
Legal source and relational histories preserve nonnegative cumulative support;
D2's Index removes zero entries. Therefore each retained contributor in a legal
nonempty relation is positive. This premise does not authorize arbitrary mixed-sign
retained states. An explicit over-retraction fault retains the negative-total
invariant witness.

- **Law:** the architecture's **Weighted relations and public keys** section
  requires one congruent public row for positive support, removal at zero, and
  rejection of a negative aggregate before publication. The frozen error-site
  contract supplies development text and production codes 129 and 131.
- **Reach:** `query.distinct-contribution-congruence` preserves its 20-run budget,
  fixed seed 2326 and original constructed history names. It adds standalone
  compilation, partial/full signed retraction, atomic cancellation, and a
  negative-total fault to the existing positive conflicts, congruent duplicates,
  and atomic replacement. Five fresh builders per receiving path, host mode and
  applicable change enforce at least five generated histories per declared state
  in each fixed and fresh campaign. Every builder has a missing-state control.
  Development, production and synchronous processless drains record their actual
  host mode before admitting its reach.
- **RED before production:** the expanded unchanged-production owner passes
  1,025 contribution units; the complete then-current DISTINCT receiving owner
  passes 2,063 units. Disabling/removing the negative-total guard and returning
  undefined for zero support each fail the authored `change` comparison. These
  are enforcement REDs against deliberate mutants, rather than a newly found
  production-law violation.
- **Production:** reject a negative total before handling zero, so the adjacent
  negative/zero boundary is observable. Select the first retained contributor
  and compare all retained contributors under the legal-support premise above.
  This removes the redundant positive-weight search/filter, optional access,
  and unreachable no-positive-contributor fallback. Error code 130 remains
  reserved in the frozen catalog with a retirement reason. A second reviewer
  challenged and accepted the support premise after inspecting the signed-batch
  controls.
- **GREEN and mutants:** the lean reducer passes all 2,063 then-current DISTINCT
  units. A later complete owner baseline, including the concurrently added source
  admission histories, passes 2,324 units twice with no nondeterministic tests.
  The full AST range of `canonicalizeSelectedRows`, including its five nested
  functions, contains 34 instrumented mutants. All 34 are killed on reproducible
  law routes: zero gaps, zero unowned sites, and zero runtime-only crash verdicts.
  The census pins compiler source SHA-256
  `a99c34b719bc1ec503926883b563d6972dbb4b6156fcf695222eff32c09786cf`.
  Separate exact one-unit seed/path replays reject all eight development,
  production and processless diagnostic variants for codes 129 and 131 at
  `change`. A preceding census with a stale property registry was blocked and
  supplies no mutation evidence.
- **Limits:** this extension judges exported compiler result deltas after a full
  synchronous graph drain. Its fault injection does not claim adapter, framework,
  facade-event or arbitrary scheduler coverage. It uses finite integer weights,
  numeric selected/order/correlation fields, and legal cumulative support except
  for the named invariant fault. The existing public DISTINCT collision owners
  retain their public transaction-boundary judgments.

For ORC-001–003 and 009, contract, independent contribution integration, legal
history domain, boundary mapping and comparison prose stay beside the executable
owner. ORC-004's bounded controls vary keys 1–100, selected values -100–100,
support 2–8 and replacement/over-retraction increments 1–20; retaining support,
removing all support, canceling a contribution and replacing it distinguish the
axes. Noninteger weights and arbitrary malformed retained relations are excluded.
ORC-005/006 use exported compilation and named drain comparisons, including the
34 complete-range kills. ORC-007 retains fixed/fresh campaigns and the exact
seed/path replay interface. ORC-008 retains only current contribution support;
duplicate support is distinguishable by a partial retraction. ORC-010 uses the
existing cleanup-preserving driver and records graph errors as observations.
ORC-011 has no newly named shared semantic fault requiring a second formulation;
the independent review instead tested the support premise and recorder faults.
ORC-014 makes no external-provider or host claim from this controlled compiler
boundary. ORC-015 is enforced per constructed receiving path and mode, including
missing-state calibrations. ORC-016 keeps all executions within `oracleProperty`
with one model/driver/check. This entry supplies ORC-012's scoped evidence; it does
not claim that unrelated cluster owners have completed their audits.


## Grouped reference scope, 2026-12-01

- **Law:** the live-query guide's Having Clauses and Query-Branch unionAll
  sections define the callback inputs and projected result namespace.
  The architecture's Identity and route-context transport sections require
  captured references to follow their lexical binding and semantically
  different plans to retain their distinction. A group uses its own
  input fields as its keys. A selected aggregate supplies its computed
  value when HAVING names that aggregate. These are existing laws.
- **Reach:** `aggregate.result-union-group-fields` adds nongrouped admission
  and wrapped-count histories through the root, inline include and child
  Collection. `aggregate.grouped-parent-binding` crosses structured SELECT
  and HAVING, ordinary and `$selected` ancestor bindings, and both include
  routes. `aggregate.having-reference-scope` compares three HAVING forms
  with bound and flat inputs, and
  `ir-identity.grouped-having-scope` compares independent reconstructions
  of the before- and after-SELECT plans. The Linux run covers the root and
  QueryRef placements. Each constructed builder completed five histories
  in each fixed and fresh campaign.
- **RED before production:** the one-worker focused aggregate selectors
  ran at compiler SHA-256
  `d2fc983872c8c45340963135e74030d678d770aa2891060be8f634f350da3192`
  and group-reduction SHA-256
  `85ecc52cf3a1dfc093acb7ebb32ccd35e690ae76a6090c0e400059581e529277`.
  `aggregate.having-reference-scope` reported 11 failures and 42 passing
  units. A flat projected predicate kept the input group, a flat direct
  HAVING aggregate lost both groups, and a projected predicate over an
  actual source named `$selected` rejected valid admission. All three
  are `preload` violations. The separate nongrouped, wrapped and ancestor
  selectors reported 50 failures and 83 passing units. They reject wrong
  admission and wrapped counts at all three receivers, plus captured
  ancestor SELECT and HAVING results at both include receivers.
  Ordinary spellings and the authored before-SELECT controls pass.
  The identity selector reported eight failures and 13 passing units.
  Both `$selected` plans shared the identity of the input predicate even
  though the projected predicate can keep different groups.
- **GREEN:** the repair distinguishes projected references from lexical
  source references and supplies route metadata to structured group
  evaluation. The Linux receiving selectors report 70 original
  failures and 164 passing units, including QueryRef placement. The
  identity selector reports eight original failures and 13 passing units.
  The separately selected receiving and identity controls pass 128 and
  eight units. The candidate passes 2,572 units across nine neighboring
  suites. Package typechecking reports zero diagnostics in the grouped
  source and oracle files. Concurrent diagnostics elsewhere remain.
- **Mutant:** eight targeted substitutions restore the old source
  classification, route omission, scope-blind group comparison, untagged
  aggregate and projection refs, or scope-blind query identity. Each
  substitution fails its oracle at preload or at the plan identity
  comparison. The exact AST census runs separately.
- **Limits:** the focused results cover eager Collections, one group move
  or one parent update, and stable plan identity. The full mutation
  census, integrated package typecheck and shipped-byte measurements
  remain pending.

The complete grouping census of the first repair judged 285 sites. It
recorded 234 kills, 33 survivors and 18 unreached sites. All 84 stable
keys retained from the earlier 130 kills still reject their mutant. The
other 46 identifiers refer to replaced or removed source anchors.
The remaining gaps motivated authored aliases that spell compiler slots,
ordinary and overlapping routes, and a functional HAVING that reads the
captured parent namespace. Equal group expressions now have explicit
controls beside differing function name, arity, literal and path length.

A separate observed defect concerned projection-form `caseWhen`.
An aggregate condition can select a nested object whose fields depend on
the current group's rows. Its missing default has the same documented
`undefined` result as a nongrouped object projection. The new
`aggregate.conditional-group-projection` grammar constructs both forms
with varying member counts and values. It compares both groups at preload,
insertion and deletion. The focused original and restored-null runs each
fail both constructed units at preload. They observe `null` in place of
`undefined` when a branch does not match.

The subsequent repair registers nested aggregate reads in one pass,
compares typed grouping expressions, and lowers structured HAVING group
keys to the reduced row's values. The structured evaluator reads those
values directly and keeps the selected output intact. It also preserves
the absent default's `undefined` value. The candidate passes 2,802
neighboring units at group source SHA-256
`7078d7af5c9511354875b6b6c38fecc25a8c45d12483cb2238d6db732fc46f41`.
The scoped typecheck reports zero diagnostics. The exact census of
that reducer judged 259 sites, killed 256 and identified three gaps.
All 134 retained kill keys from the preceding run remain killed.
One gap forces the direct aggregate into the wrapper path. The other
two admit a HAVING aggregate whose operator or input differs from the
selected aggregate.

The next reducer stores direct and nested aggregate values in the same
reduced row and compiles selected projections against those slots.
Every projection keeps its authored field order, and the reducer
keeps direct aggregate and user alias names separate from generated slots.
The same nine suites pass 2,978 units with both implementations.
Removing the reduced-slot qualifier fails the wrapped aggregate law
at preload through the root, inline and Collection-valued receivers.
The new HAVING admission states vary the operator and the operand
independently. After classification by the concrete error type, all
3,189 units across the same nine suites pass, together with strict scoped
lint and the complete DB test typecheck. With both campaigns pinned to
seed 2326, removing either conjunction fails 16 constructed units at
preload. Eight
calibrations also report a failed clean run. The eight selected
determinism units still agree across repeated runs. The exact census
of the final reducer remains pending.

The subsequent 286-site reducer census killed 278 sites. All 175 stable
kill keys retained from the preceding census still reject their mutants.
Three gaps reached real projection choices. The alias histories now put a
direct aggregate beside a conditional's nested aggregates. They vary the
direct alias across ordinary, compiler-shaped, and missing-prefix forms
and compare the direct sum and the conditional value separately. The
dropped-prefix mutant fails eight selected units at preload. The branch
and default also return the authored group key, and the condition reads
that key while choosing a branch. Skipping the conditional rewrite fails
20 selected units at preload. All 29 expanded units pass unchanged
production. Five other sites cover pass-through checks outside the
rewrites already performed by the two projection traversals.

The terminal pass delegates directly to the expression matcher after
handling conditionals and nested records. Its overloads preserve the
expression types without the redundant pass-through guards. The final
reducer census judges all 275 sites in 11 complete function bodies at
SHA-256
`7ef32f1f93fe6272c094eea67f9b0cecc4eab7ee4614657885ad95485669dfc6`.
It reports 275 kills and zero gaps. The baseline passes 1,438 owner units
with no nondeterministic tests. All 272 retained kill keys from the
286-site census and all 175 retained keys from the earlier run still
reject their mutants. Strict scoped lint and scoped types pass.

Projected reference provenance now uses an internal qualifier carried
by the existing immutable reference. Generic proxy recognition and
reference conversion match their original source. The projected-path
identity mutant fails the distinct projected field comparison. A
separate generated reflection route reads the projected alias from its
own property descriptor. A source named `$selected` used to make
enumeration throw because the proxy reported that alias twice. The
original and restored-duplicate implementations fail that route at
preload. Ordinary aliases pass 16 selected control units. The
deduplicated scope passes 2,930 units and the DB test typecheck.

The first qualifier representation widened the public
`IR.PropRef.sourceAlias` field and its constructor parameter. The
compatibility probe observes the alias directly and after spreading the IR
reference. It also compares identity after a real QueryRef placement and
confirms the placement from the returned query. Each of its eight states
reaches five constructed histories in both the fixed and fresh campaigns.
The widened implementation fails 26 selected units. Its projected alias
observation and both public TypeScript compatibility assertions reject the
symbol where a string is expected. The repair keeps the public alias and
adds a nonenumerable scope marker. The focused aggregate and identity
suites pass 637 units, with strict lint for the owned files and a full DB
test typecheck. Dropping the marker fails the scope identity observation.
Making it enumerable fails the projected alias observation.
The same property reads the binding descriptor of generated bound refs
and checks omitted metadata on a bare ref. It rejects unconditional
alias or binding fields and an enumerable binding. All 37 focused units
and strict scoped lint pass after using the descriptor's default
nonenumerability.

The following reference census killed 198 of 269 sites. All 103 stable
kill keys retained from the earlier census still reject their mutants.
It killed all 17 sites in the scope reader and public reference constructor.
The remaining 71 sites concerned the callback proxy and canonicalization.
A strengthened descriptor path also reads the same projected ref twice,
checks reference metadata and missing properties, and defines and reads a
symbol on the ref through native reflection. All 32 baseline units pass.
The cache, symbol, metadata and missing-alias mutants fail at preload.
The implementation then uses each ref's child cache and shares metadata
lookup across the reflection traps. Six neighboring suites pass 3,100
units with strict scoped lint and no scoped type diagnostics.

Persisted demand coverage uses the exact serialized demand key. A separate
reference-predicate grammar matches the deployed key format in 89 selected
units on `d3aec600e`, then remains green with the grouped repair. It covers
flat, nested, and explicitly qualified paths across bare references, equality,
all four order comparisons against signed zero, and membership with repeated
candidates. The identity oracle also independently varies lexical source
roles, flat result paths, selected aggregates, conditional branches and
defaults, and correlation and materialization inputs. These properties
compare stable addresses. The receiving aggregate and include oracles still
own row publication.

Two identity controls isolate inputs that a second difference had masked.
The parent predicate changes its threshold while both plans capture the
same parent field. The scalar include and object include select the same
child field under the same spelling, so the scalar instruction alone
changes the result. Dropping either input fails its identity comparison.
The ref canonicalizer now encodes the path once and substitutes the lexical
binding in its first segment when one exists. The persisted demand controls
and the six neighboring suites pass 3,040 units with strict scoped lint
and no scoped type diagnostics.

### Selected ordering scope

Ordering by a source reference and ordering by a projected reference use the
value that each callback names. Opposite orders have different query
identities. A bounded provider request must use the stored field that supplies
the requested order. The live-query guide's Ordering by SELECT Fields and
Query-Branch unionAll sections and the architecture's identity law govern
these comparisons.

`ir-identity.selected-ordering-scope` crosses ordinary and `$selected` names
with eager bound sources, flat result unions, and a bounded on-demand source.
Two generated rows have opposite input and projected ranks. The model sorts
the rows separately for each scope. The production driver observes the two
orders, both plan identities, and every finite provider field.

On pre-edit source the oracle records 11 failures and 18 passing units. An
eager bound source named `$selected` publishes opposite orders under one
identity. A flat union loses its authored order after SELECT. A bounded
on-demand source receives the input rank field for a projected sort.
The repair marks every post-SELECT reference, carries a flat union's authored
field when a sort reads it, and translates the projected sort to its stored
field before issuing a finite request. The new registration passes all 29
units. The identity and neighboring runs pass 155 and 2,203 units,
respectively, with strict scoped lint. Removing the marker, either half of
the authored-field transport, the projection lookup, or the provider term
translation each fails at its corresponding comparison.

The broad run also exercised old Effect reload fixtures from a separate
snapshot. The 60 selected reload failures are identical before and after the
ordering repair at seed 2326. This record establishes the ordered-scope
comparisons for the controlled eager and on-demand receivers described above.

The final source audit `v251` passed 23,944 units across 28 owners in both
baseline passes with zero nondeterminism, including the integrated replay
receiver. The complete `followRef` body killed all 84 current sites,
including the four selected-result scope sites, and retained all 80
previously killed stable keys. Its source SHA-256 is
`8257d80ab57d51cd5e5be570ad916cc84a690e5fbc7e6d9e261db8e2dba70b95`.
The complete `compileRef` body killed all 33 current sites and retained all
32 previously killed stable keys that still apply. Its source SHA-256 is
`c051cfd46e9a1a6b8eedfbd79f81a27328b71ec0b28d45784549e4a3f4379ff7`.
The `v251` report finished with 294 kills across its 296 sites and retained
all 148 applicable older `processOrderBy` keys. The two survivors were
the provider-term edits described below.

The focused source audit `v261` passed 7,523 units in each deterministic
baseline. It killed all 44 sites in `warnOrderIndexFallback`,
`isProviderOrderPath` and `resolveCompareOptions`, and 29 out of 31 selected
`processOrderBy` sites. The shared-source order oracle rejected the stale
window offset at its wider-first coverage comparison. Two provider-term
edits survived both source audits. Returning `undefined` for a rejected
term has the same effect on `.every()` as returning `false`. The term's
projection marker is unnecessary once the stored-field resolver admits it.
The compiler now uses that stored field for both authored and projected
terms. It preserves the fallback for a term that the source cannot supply.
The compact source passed 7,702 receiving units, strict scoped lint, and
the DB test typecheck. The `v264` census passed 7,536 units in both baseline
passes with zero nondeterminism. It killed all 216 current sites across
`processOrderBy`, `warnOrderIndexFallback`, `isProviderOrderPath`, and
`resolveCompareOptions` and retained all 193 applicable stable kill keys
from the preceding broad, targeted, and provider compiler reports, including
all 149 keys shared with `v251`. The exact source
SHA-256 is
`53175ddb067a5acd9f081c3a800f6022aa48f1a7fb032753e9a54ed94d695710`.

### Captured parent admission and query identity

The route-context contract requires the child to receive every parent field
it names. The identity contract keeps a plan that can read the field separate
from one whose missing capture rejects preload.

The 210-site identity census passed 7,215 baseline units across nine owners
with zero nondeterminism. It killed 198 sites and retained all 132 stable kill
keys shared with the preceding census. Three surviving edits dropped the
parent projection or replaced its serialization with `undefined`. The former
identity grammar changed child queries when it changed their captures, so
the child expression alone could still identify each query.

`ir-identity.captured-parent-admission` builds one controlled eager parent and
child with a generated numeric value. Both plans use the same structured
child SELECT. The faulted plan omits the named parent capture or substitutes
another field while preserving the number of captures. The driver reads the
complete child value during preload, requires the incomplete plan's
`QueryCompilationError`, and compares both identities at construction.
The fixed and random campaigns each reach three omitted and five substituted
captures at seed `2326`.

The Arca command
`vitest run tests/query/ir-stable-identity-oracle.test.ts -t captured-parent-admission`
passed all 13 units on the current production source before simplification.
Forcing the projection branch false and replacing the full projection map
with `undefined` each failed eight units. Replacing each serialized member
with `undefined` failed five units, including the same-cardinality fault at
the identity comparison. This receiving path uses a single eager include
and models the malformed capture only at the caller-provided IR boundary.

The canonicalizer reads the second membership operand after checking arity.
Aggregate and include records encode missing operator code in their existing
discriminant. Conditional records use their branch and default values. The
include uses the field recorded by its enclosing SELECT, and the scalar
field goes through the same value encoder for named and absent fields.
These changes keep the saved demand format and alter the spelling of some
structured query identities. Six neighboring suites passed 3,053 units,
strict scoped lint, and the package's test typecheck on source
`08778ee542fba2968571719aeaf3c0c57aa9e22bf6646c300e5cc096abb5cc7c`.
The exact `v259` census passed 7,365 baseline units across seven owners in
both passes with zero nondeterminism. It killed all 108 current sites and
retained all 60 stable kill keys shared with `v250`. The new property killed
the native projection-branch omission, whole-map loss, and per-member loss
sites. The per-member loss failed the substituted capture at the identity
comparison.

## Runtime snapshot diagnostics and pending-receipt simplification, 2026-12-01

The existing `includes-temporal.snapshot-admission` model rejected contradictory
snapshot acceptance and receipt signals, but its observation accepted any
`Error`. Thus a missing-process `TypeError` could satisfy the intended invariant
failure. The reference model now reads error 159's frozen catalog entry and
checks its exact class name and development or coded message. The law is
unchanged: a replacement must establish admission before linking coverage,
releasing established work, or claiming readiness; the production-message
maintainer decision determines its diagnostic. The grammar preserves the three
existing states and adds their product with development, production, and a
controlled unbundled runtime without `process`.

Each constructed builder returns a fresh history and retains its own required
state in a WeakMap. The comparison checks this obligation as well as the actual
fault/environment cell, including when a construction appears in a generated
campaign. Bound missing-state calibrations cover all twelve builders; six
wrong-diagnostic controls retain the remaining observation. Each of the nine
new cells reached five constructed histories in each fixed and random campaign,
besides generated histories. The final focused baseline passes 68 units.
The independent review caught and repaired the initially missing per-builder
obligation before production changed.

The accepted initial acquisition is also a modeled component admission
observation. A valid initial call that production rejects is judged there;
fixture construction and cleanup remain outside its captured boundary. This
prevents an always-throwing mutant from escaping only as a setup error. On
unchanged demand-controller source SHA-256
`12cca366d9b7d01dd5bd62ab3edbafcb49e0012298b57eaafb516d03cfab6dd0`,
all seven exact mutations M116–M122 fail with `OracleViolation`: forced or
removed admission rejection, inverted admission, and every diagnostic switch
or message corruption. The unchanged owner passes and scoped ESLint reports
zero errors or warnings. These are oracle enforcement repairs, with no product
law revision and no claimed original-production RED.

The pending-receipt census also exposed a redundant intersection test at the
end of `setDemand`. Every retained segment already passed the intersection
filter against `nextKeys`. An appended segment takes nonempty keys from
`added`, a subset of `nextKeys`, or from `nextKeys` itself. Synchronous replacement
completion can retain only that replacement. A callback that changes or clears
the demand is caught by the post-release identity check and returns before
pending receipts are read. No controller operation mutates a segment's keys.
Therefore every segment at this checkpoint already intersects the demand.
The production cleanup removes only that conjunct, preserving the pending-state
check; it adds no fallback, optional state, or allowance.

Before that cleanup, the full temporal and repaired source-health owners pass
1,984 units on the saved original controller. After it, the same command and
owners pass 1,984 units again:

```sh
pnpm --filter @tanstack/db exec vitest run tests/query/includes-temporal-oracle.test.ts tests/source-health-oracle.test.ts --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
```

The cleaned controller SHA-256 is
`5b8f88c879b0087dd5b096ca691ee5a8bf88b8d1b7fcd67ac509a630a7384ac6`.
Both mutations of the remaining pending expression fail: replacing its value
with `undefined` fails `snapshot-admission` at `established admission`; reversing
its pending-state equality fails `key-outcome-reentry` at `delivered outcome`.
A broad earlier mutation run that stopped at an uncaptured setup throw is not
credited for the former. The exact proof uses its proper component-admission
route. The historical conjunction mutant is gone because the redundant code
was removed, not because a surviving mutation received an allowance.

The package typecheck of the verification snapshot still reports concurrent
errors outside this extension, with no temporal-owner diagnostic after the
explicit Observation annotations. It is not a clean integrated typecheck.
The evidence covers controlled core admission, diagnostics, key outcomes and
neighboring temporal/health histories; it makes no provider, framework,
real-browser, arbitrary corruption, or full-runtime-census closure claim.


The attempt-only notification condition was then removed, retaining the
state-retirement and physical-acquisition attempt fences. r9 adds successor
truncate from inside the replay announcement itself, beside status reentry.
All 12 healthy generated campaign controls pass before and after the deletion.
They compare physical acquisition count, current completion identity, correct
truncate cause, pending barrier at publication entry and held-to-fulfilled
receipt. The one shipped callback consumer is Effect: `trackInitialLoad`
deduplicates the same promise, and ordered replay settlement deduplicates by
completion identity. Repeated cursor invalidation starts no provider work.
The types and architecture now make this permitted notification multiplicity
explicit; counts do not grant ownership. The resulting subscription SHA-256 is
`97b3fbed4580e8b3afbcb07aece72fa1d684ceda4778558f9961dc2bbd5c0512`.
The default cleanup counterexample remains independently retained and open.

## Complete reference discovery and source admission instruments, v219–v225

The completed evaluator portion of v203 kills all 35 current `compileRef`
sites, including its nested functions, at source SHA-256
`1c7a682cba3b52afa7ef5e6b7130de84fe1ded7741b0403ba07e1771cba79b75`.
There are no surviving, unreached or crashed sites in that function. The
remaining sites in v203 belong to the separately changed discovery function.

The compiler owner now has a direct dependency-discovery instrument. Its model
names one authored ancestor ref before constructing IR. The production driver
places it beside a local ref and repeats its use. Twelve placements cover
plain/residual WHERE, joins, grouping, plain/residual HAVING, ordering,
selection, FROM/JOIN QueryRefs and both union forms. Each placement crosses
bound fields, path-only fields and bound whole-source captures. A flat
result-union field supplies the unbound single-segment neighbor. The model does
not walk IR, infer scopes or call a production classifier. The comparison
records complete dependency paths and bindings, retaining duplicate and
unexpected refs. This is static dependency discovery, not a claim that the
component receiver executes or admits those query plans. The public context
owner remains responsible for route transport and materialized rows.

A separate direct `processSource` receiver constructs a real Collection and D2
input, then supplies a concrete source, an unbound descriptor, an absent input,
or an unsupported source kind. These are explicit collaborator faults, with
healthy controls, for FROM/JOIN roles and ordinary/empty aliases. The model
uses the public error catalog and the descriptor binding contract. It checks
exact development diagnostics, including an unrelated available input key,
and requires rejection before any alias binding is installed. Production
errors become observations at that boundary; fixture construction and cleanup
stay outside it. No query execution, recursive metadata or provider claim is
made by this instrument.

Both new properties preserve randomness, use run budgets of twelve with seed
2326 plus the same random campaign, and have five fresh constructed builders
per state. The authored grammar excludes an ambiguous unbound whole-source
capture; it instead treats the result-union's unbound flat field as local.
Removing a placement loses that distinct recursive or expression boundary.
Removing reference form loses either binding identity, namespace lookup, or
whole-source discovery. IDs and literal field segments vary independently.
The legal source control distinguishes rejection from a broken fixture.
Missing-state calibrations use the same model, driver and comparison.

v219 passed both selected properties and scoped ESLint. Its complete package
typecheck was not green: a concurrently edited cleanup oracle had unresolved
history fields. v221 therefore checked the three affected oracle receivers and
all their imported production/support code with an explicit focused tsconfig;
that check, scoped ESLint and the two selected properties passed. It is not
reported as a complete package typecheck. Whole changed package sources and
support modules were captured together after earlier partial overlays exposed
cross-agent signature skew.

All twenty separate v220 mutations reached `OracleViolation`. Fifteen exercise
discovery: removing local alias/binding classification, changing residual
expression handling, losing join/group/HAVING/order/select dependencies, losing
FROM/JOIN/source-union/result-union recursion, losing whole captures, exporting
flat result fields, or failing duplicate-use elimination. Five exercise direct
source admission: omitting descriptor rejection, accepting an absent input,
losing available-input diagnostic data, choosing the wrong source-kind error,
or omitting binding installation. No runtime crash or setup error is counted.
v223 replays the local-alias and input-diagnostic failures using their captured
current unit names and paths; each runs exactly one requested unit and reports
the same named violation.

The required changed-file oracle feedback passed in v215c. Its first attempt
had no comparison branch in the disposable clone. A second attempt exposed
macOS AppleDouble files unpacked from the archive as invalid TypeScript. The
comparison was anchored to the verified merge base, and only those generated
metadata files were removed from that ended scratch. Later archives use normal
Python tar entries. No lint rule was disabled.

v222 selects every current AST site of `collectExternalRefsFromQuery`, including
nested functions, and executes its direct compiler and public context owners.
Both unmutated contexts pass all 3,825 units with no nondeterministic route.
The report judges 65 sites: 64 killed, one survived, zero unowned. The sole
survivor changes a filter callback's rejection value from false to undefined;
Array.filter observes those values identically. The local follow-up removes
that callback and its unused boolean-return protocol, collecting accepted refs
with a direct loop. Ordering, duplicate elimination and the expected model
remain unchanged. The complete post-loop verification is still pending;
the representation gap is not granted an allowance.

The later v224/v225 runs complete that pending verification. v224 passes the
focused three-oracle imported-code typecheck, scoped ESLint and both direct
properties (842 selected units). Aggregating each campaign's constructed and
generated-unit reach reports, all 36 dependency-discovery states reach 25–27
histories in both campaigns. All 16 source-admission states reach 25–27
histories in the fixed campaign and 25–28 in the random campaign. The earlier
pending verdict above remains the record of what was known before those runs.

v225 selects the complete current AST range of
`collectExternalRefsFromQuery`, including both nested functions, at builder
source SHA-256
`11be47542b77ca5caa97a51d1fb9593e80d669b754da19b506ff5507135a108f`.
It selects byte offsets 40773–43041, lines 1315–1380: 61 sites, all 61 killed,
zero survivors, unreached sites, runtime crashes or unowned sites. Both owner
files pass all 3,825 baseline units. Native results and the exact resumable
command are retained under
`~/work/db-replay-census-retry-results-1130/final-query-v225-discovery/`;
the local copy is `/tmp/db-final-query-v225-results/`. v224 validation is
under the sibling `final-query-v224-discovery-boundary/` directory. Both use
source/support snapshot SHA-256
`d3aa691e897b3391ddc62e00808a12ea4bf935645249de156f7387b63e002887`.
The collector and `compileRef` function censuses are complete at these source
pins; this does not close other compiler functions or the larger PR.

The v222-to-v225 stable-key comparison retains all 47 unchanged killed keys.
Twelve guard keys change only their enclosing rejection from `return false`
to `continue`; their matching current guard mutants all remain killed. Five
old keys belong to the deleted filter return/boolean protocol. The current
append statement and array return are both killed in v225. This accounting
distinguishes unchanged-key retention, reanchored guards and deleted code;
it does not report the deleted keys as exact current-site kills. The complete
key table is `/tmp/db-final-query-v222-v225-retention.json`.

Review after v225 found a formal declared-reach calibration gap: six properties
had five constructed builders per state but supplied the missing-state control
only for builder zero. Their calibration lists now check every builder. The
properties are dependency discovery, reference paths, selected-source binding,
compiler admission, source-union join namespaces and join bindings. Their
models, histories, production drivers, comparisons and run budgets are
unchanged. The source-admission owner separately receives the same correction.

v254 passes 2,968 selected units across the three affected oracle files,
including those seven properties and the new six-cell source-predicate
property. Every declared state reaches at least 25 generated histories in both
campaigns: 36 dependency, 33 reference-path, 24 selected-binding, 16 source
admission, 14 compiler admission, six source-predicate, six source-union join
and ten join-binding states. The focused imported-code typecheck and scoped
ESLint both exit zero. The source/support snapshot SHA-256 is
`3c55263b21c8365849919b34c11c09138de21d5c15b151f40167bebcc20c38ab`;
the actual archive manifest is `/tmp/db-final-query-overlay-v254.json`.
Results are retained in the sibling remote directory
`final-query-v254-calibration-builders/` and locally in
`/tmp/db-final-query-v254-results/`. These added controls strengthen the
calibration obligation; they do not replace the earlier production REDs or
mutation evidence.

The coordinated root330 snapshot starts the next complete join census, v251.
It selects all 200 current AST sites in `registerLazyDemandPlan` (7),
`processJoins` (122), `analyzeJoinExpressions` (64) and `getActiveSource` (7),
including their nested functions, at joins source SHA-256
`32f0c2c3e4953a90285cbbaa26970ceb1ab2682c69c2ba2eaa7dd5aacb628155`.
An earlier v246 setup selected the same scopes but found no owner files because
its glob repeated Vitest's `tests` directory. It refused before baseline and
supplies no mutant evidence. v251 uses `**/*oracle*.test.ts` without an owner
exclusion and discovers 53 owning files.

At this pending checkpoint, 51 baseline owner files pass and two fail. The
group owner's conditional default projection is already under repair. The
ordered-window owner fails its new nested QueryRef/union acquisition premise.
A direct root330 reproduction runs five failing and 72 passing units. At
`nested acquisition premise`, the initial middle write has not applied, the
middle acquisition is held, and no leaf acquisition is held. This does not
establish a publication mismatch. The responsible owners receive the exact
diagnostics; neither owner is excluded from the census. Its native results
remain provisional until the baseline is repaired. Artifacts are under
`final-query-v251-join-functions/`; the direct diagnostic log is
`~/work/logs/db-final-query-v258-ordered-baseline.log`.

The completed v251 report records 173 kills, 17 survivors, one crash and nine
unreached sites across those 200 sites. Registration and active-source choice
each kill all seven sites. The enclosing `processJoins` scope kills 120 of 122;
the analyzer kills 39 of 64. These remain provisional results under the two
failing baseline owners above, rather than a clean complete census.

The join-binding grammar then adds constants on either operand, same-source
bound/path-only/mixed references, an actual same-named ancestor with a distinct
binding, and invalid available-only or joined-only expressions. The comparison
now observes the documented development diagnostics (error catalog 63–68)
instead of accepting any `JoinError`. Its independent source recipes state the
expected binding relation without traversing IR or reusing compiler roles.
v270–v272 expose fixture errors in the new same-name ancestor construction;
they supply no production RED. The repaired fixture uses a real containing
query and its required correlation, and installs the malformed equality before
the include builder copies it.

v273 passes 426 selected units across join bindings and captured join operands,
with imported-code typechecking and scoped ESLint both passing. The nineteen
join-binding states each reach at least 25 histories per campaign. v274 matches
the 25 prior analyzer gaps by stable key and kills 24 at named comparisons,
including the former ancestor crash M187 and all same-source/left-source/
right-source diagnostic gaps M212–M232. The remaining M194 survivor admits a
mixed available operand beside a pure joined operand; that missing twentieth
grammar form is authored, with its baseline and native result pending. The
captured-operand owner records construction and initial-publication failures
before applying its unchanged binding/row comparison. A missing ancestor role
therefore reaches the intended comparison instead of crashing its driver.

The demand-work owner separately adds a computed peer key that admits no
keyed-demand plan. After lawful group insertion and retirement, it compares
registered plan count, delivered keys and demand entries visited in the next
graph step. Its model permits one active stored-key entry and zero entries
without a plan. Five fresh builders per state enforce constructed and generated
reach, and every builder has a missing-state control. v275 passes 47 units,
typechecking and scoped ESLint, with both states reaching at least 25 histories
per campaign. v276 rejects M122's forced empty-target tap at the demand-entry
work comparison: one native site, one kill, zero gaps and zero nondeterministic
routes. The existing single shared ledger and nonempty-target guard remain.

The zero-elision already removes a demand entry when its cumulative support is
zero. Legal relation support is nonnegative, so each remaining entry has positive
support; the later `weight >= 1` filter is redundant. Removing that filter
deletes M147's branch rather than granting an equivalence allowance. Current
full-owner validation and complete function reconciliation remain pending.

v273–v276 use joins source SHA-256
`7f24b788ab22a8a38eea1eac22257be8dc23ed20f441436166340f7dcaa5ddc7`.
AST-body reconciliation with root330 confirms all four selected function texts
are unchanged at that pin; neighboring source-helper changes do not transfer
their mutation obligations into this scope. Removing the positive-weight filter
changes only the `processJoins` body among these four. Reconciliation is retained
in `/tmp/db-final-query-v277-body-reconciliation.json`. Artifacts are in the
`final-query-v273-join-bindings`, `final-query-v274-analyzer-gaps`,
`final-query-v275-join-bindings` and `final-query-v276-analyzer-gaps` directories,
with local copies under `/tmp/db-final-query-v{273,274,275,276}-results/`.

Subsequent v277 passes all 5,321 units across the complete DISTINCT/compiler,
cold-join and alias-shadowing owner files after the redundant filter removal.
Imported-code typechecking and scoped ESLint both pass. All twenty join-binding
states reach at least 25 histories in each campaign; the two demand-work states
reach minima of 31 fixed-seed and 30 random histories. The summed reach is in
`/tmp/db-final-query-v277-reach.json`.

v278 closes the last reported analyzer gap: the root330 M194 stable key now
names current M191 after deletion of the three positive-filter sites. Its
`&&` to `||` edit admits a mixed available operand and fails the compilation
comparison in `mixed available operand/0`. The native report records one kill,
zero gaps and zero nondeterministic routes over 448 clean selected units.
The malformed histories stop after their compilation observation, so a wrong
admission cannot replace that comparison with a later malformed-graph crash.
Together v274 and v278 reject all 25 prior analyzer gaps. These targeted runs
do not substitute for the complete current function census.

The v277 source/support archive is pinned at SHA-256
`ba86bf7617793a72b50f3418d42490f923d760cb85d8c9ccf83c1db3ba80806f`,
with joins source
`7c15e64c2fdc52941904faa4b09fef6ca64dd10013dc44785fdb9c9c2cf77d0c`.
v279 starts a new complete AST census of the same four functions on that exact
snapshot, including nested functions and all discovered owning files, without
an owner exclusion. Its final native results remain pending. Remote artifacts
use `final-query-v277-final-baseline`, `final-query-v278-analyzer-gaps` and
`final-query-v279-join-functions`; completed local copies are under
`/tmp/db-final-query-v{277,278}-results/`.

v279's first all-owner baseline has two failing owners on that frozen snapshot:
`collection-subscription-replay-oracle.property.test.ts` fails 543 of 2,592
units in `subscription-replay.reload-during-replacement`, and
`ordered-work-oracle.property.test.ts` fails 62 of 1,426 units in the new Effect
superseded-replay receiver. The earlier aggregate and ordered-window-call
baseline owners now pass. These new failures are forwarded to their component
owners. No failing unit supplies a mutation verdict; the full result remains
provisional until the applicable current baseline passes. The all-owner census
continues without an exclusion.

A v280 diagnostic challenged the meaning of the active-source helper's cold
footprint witness. With cold Post/Tag Collections it acquires only matching
Post10/Tag7. Separate live peers that first retain Post10 and Tags7/8 change
the sizes to 1 and 2; the unchanged size heuristic then starts an unfiltered
Post acquisition, installs Post11 and requests Tags7/8. Public rows remain
correct. The two ordinary diagnostic cases pass their row comparisons.

This establishes extra acquisition, not a contract defect. The eligible
projected Tag.id target and applicable indexes show an optimization opportunity,
but do not alone establish mandatory outer-filter pushdown into an independent
joined QueryRef. The guide's first-equality candidate rule still permits the
inner join's Post-active plan. Law 12's correlated-work promise cannot silently
become an exact active-side or minimal-transfer rule for every subquery.
The existing cold fixture remains its bounded evidence; no warm-cache oracle
law, side-selection rule, source repair or gap allowance is added. The public
row/extra-acquisition distinction is retained in
`final-query-v280-warm-choice/probe.log` and
`/tmp/db-final-query-warm-choice-v280.test.ts` for any later contract decision.

The exact tie-choice mutation is then isolated in v281: change the helper's
`leftCollection.size < rightCollection.size` to `<=`, in an ended scratch
checkout only. Both cold and peer-warmed diagnostic cases still return the
correct public row. The cold case now acquires Posts10/11 and Tags7/8, so the
existing cold witness distinguishes this edit solely through its exact
installed-source footprint. The keyed field still belongs to the correct
Collection; this is not a demonstrated lexical-routing failure.

The helper's earlier seven native kills are therefore test-sensitivity
evidence, not settled semantic closure for its tie key. The cold fixture and
its footprint expectations predate this branch, but an independent scoped
promise requiring that exact choice has not been identified. Identity and the
first-equality rule do not by themselves select between these safe local join
plans. The applicability of the correlated-work promise to this independent
joined QueryRef remains a contract question for the maintainer. No expectation
is narrowed, no source-selection policy is changed, and no equivalence allowance
is claimed. v281 restores the scratch source after the probe; the active census
checkout is untouched. Artifacts are under `final-query-v281-choice-tie/` and
`/tmp/db-final-query-warm-choice-mutant-v281.sh`.

v283 runs the existing owner itself under the same tie edit. Both lexical
alias cells pass their preceding full public-row comparison and fail at
`preload: installed posts` (`[10, 11]` versus `[10]`); its determinism check
fails for the same reason. A separate ordinary probe then carries every
authored public field (`id`, `name`, `title`, `label`) through all three
original cuts: preload, user tag movement and the new tag's label update.
Both cold and peer-warmed cases pass those public comparisons under `<=`.
This isolates the existing witness's distinguishing footprint without claiming
general equivalence of all source-selection plans. The scratch source is
restored to the recorded pin afterward. Results are under
`final-query-v283-choice-history/` and
`/tmp/db-final-query-warm-choice-v283.test.ts`.

The same authority audit also qualifies one new diagnostic distinction. The
ordinary join tests explicitly require error 64 for simple same-source pairs,
65 for source-free operands and 67 when two distinct available sources omit
the joined source. The catalog alone is less explicit about priority among
several truthful errors for a complex malformed expression. In particular,
root330 M227 skips the left-source error 66 for joined-only computed operands
and reaches generic error 68. Both reject an invalid plan. The new exact-66
comparison records a native kill, but an independent rule requiring that
priority has not yet been established. The final generic-68 branch is reachable
from the public builder's mixed available operand recipe despite its old
unreachable comment. These are diagnostic-policy questions, not evidence that
production must copy the new model's priority. The exact comparison and source
are unchanged pending that authority review; no allowance or semantic-closure
claim is supplied for this distinction.

The complete v197 census has also finished: registerLazyDemandPlan has seven
kills from seven sites; processJoins has 112 kills and 23 gaps from 135 sites;
processSource has 32 kills and 19 gaps from 51 sites. In total it records 151
kills, 34 survivors, five unreached and three crashed sites. Later semantic
instruments and repairs address specific gaps, but current complete function
reconciliation remains necessary. Cache/sourceWhere/remapping/extraction work
and lazy-window/demand work are tracked by their assigned component owners.

For these two direct instruments, ORC-001–005 are supplied by the cited lexical,
dependency and invariant laws, independent authored facts, bounded structural
and fault grammars, actual component receivers and named return observations.
ORC-006 is the twenty separate mutation comparisons, and ORC-007 has matched
campaigns and two checked direct replays. ORC-008 introduces no state machine.
ORC-009 distinguishes static dependency discovery from public query execution.
ORC-010 keeps fixture/cleanup errors outside recorded component failures; no
cleanup-fault claim is made. ORC-011 has no identified shared semantic fault
requiring another formulation; the runtime transport owner is a different
observation boundary. This numbered record supplies ORC-012. Field/whole,
bound/unbound, plain/residual and healthy/fault neighbors supply ORC-013.
ORC-014 makes no provider, framework or browser transfer claim. Fresh builders,
generated-output requirements and missing-state controls supply ORC-015.
ORC-016 uses only oracleProperty registration and shared-model histories.


## Root-load comparison transport and the Node receiving cut, 2026-12-01

The full runtime mutation census found two enforcement gaps in source health.
First, the overlapping-root helper's independent health/status/later-load
comparisons were plain assertions. Its native registration correctly preserved
an unmarked assertion as a driver error, rather than reporting a law verdict.
Those authored comparisons now use `oracleAssertion`; fixture premises,
production calls, and teardown failures retain their own errors. Exact
subscriber M16, M19 and M22 now fail the existing later-success request-error
comparison as `OracleViolation`.

Second, a tracking continuation can reject while rows and health remain correct.
The omitted callback metadata in M18, M20 and M21 is legal on the ordered lazy
repair path. Plain-source and ordered-overlap receivers do not establish that
path: their initial narrowed mutation runs stayed green and supply no kill for
those variants. The primary lazy driver now also observes Node unhandled
rejections during its public production operations. The model requires outcomes
to settle through receipts and health, with no orphaned tracking rejection.
Existing synchronous callback-throw observations are unchanged. Source-history
and overlap drivers use the same passive host observation.

The helper only adds an observer. It leaves Vitest's existing error reporters
installed, so a driver that exits before its next comparison cannot suppress a
host failure. Each driver removes its observer synchronously before fixture
cleanup. An ordinary EventEmitter support test checks capture, an early primary
throw, observer removal, preserved host delivery, and a later cleanup emission.
An independent reviewer identified the earlier suppression risk and verified
this simpler passive version; the superseded suppressing implementation is not
final evidence.

The existing lazy grammar now declares `ordered lazy query after load
settlement`. Its constructed history combines a five-step load/failure/key-change
prefix with generated suffix steps and driver options, forcing an ordered query
without changing the shared demand model. The honest fast-check unmappers make
those constructed histories recognizable by the unchanged step language.
Each fresh constructed tuple retains its reach obligation in a WeakSet; a bound
missing-state calibration rejects lost reach. Existing measured states and the
100-run random campaign remain, and a 100-run fixed seed 2326 campaign is added.
Both constructed campaigns reached the new receiving state in five histories.

The isolated final receiving experiment passes 1,990 tests across the complete
temporal and source-health owners and the passive-helper control. The exact six
mutations M16, M18, M19, M20, M21 and M22 on unchanged subscriber SHA-256
`caae2ccc5e40e77474a4ffb4e82e8aa17fac78367302bdf30e99443201106cba`
all produce named `OracleViolation` failures. M18, M20 and M21 fail
`source-health.lazy-demand-fixed` at `lazy root host settlement`; the other
three fail the overlapping-root success/error judgment. Native host reports may
accompany a corrupted continuation, but a raw host report alone is not counted
as a kill. Exact edits and hashes are retained in the experiment record.

The scoped linter identified only the new helper's method-signature style; its
local type declaration now uses function properties. The final R5 receiving
experiment also passes the scoped linter. Its build tsconfig is not the package
test typecheck, so that invocation supplies no test-type GREEN claim. The later
proper package test typecheck reports separate in-progress retention diagnostics
and no diagnostic in the host helper or changed lazy/temporal driver. The receiving claims are
for controlled Node production-operation cuts, not browser/provider behavior,
arbitrary callback errors, or fixture cleanup. No product-law revision,
TanStack/oracles defect, mutation allowance, or complete runtime closure is
claimed.

A stable-key comparison retains every one of v203's 36 killed discovery keys
in v222, all still killed. The full v203 report ultimately records 35 evaluator
kills plus 36 discovery kills, 30 discovery survivors and one discovery crash.
The direct instrument therefore closes old gaps without losing earlier kills;
the single final filter-return representation remains pending as stated above.

A separate adversarial probe rejected a proposed source-extraction invariant.
Two distinct exported QueryRef aliases can each hide the same leaf spelling
`row` over different Collections. Both union forms, wrapped or unwrapped, emit
the two expected unit-weight rows. Yet their combined alias record contains
only the second hidden `row` binding while `collectionId` names the first
Collection. A successful child result therefore need not have an alias whose
recorded Collection ID equals its main Collection ID. `innerAlias === undefined`
is a valid edge case in that shape, so its guard cannot be removed on the claim
that successful compilation makes it impossible. The probe used actual-plan
SourceIds, one consistent worktree IVM module, graph finalization, source input
and output observations. An early pre-placement-ID attempt was a setup failure
and is not evidence. This probe challenges the proposed invariant; it does not
claim a new row defect or complete source-metadata coverage.


The asynchronous retirement cleanup removes the queued-setup and Promise-
settlement generation-recovery branches and their unused
`retireStaleTruncateReplay` helper. Cleanup and reload synchronously retire
replay identity before those asynchronous callbacks execute; their identity
checks remain. The synchronous adapter/acquisition generation and attempt
fences remain independent and unchanged. In r10, the 516-unit generated
selection passed before and after each generation branch was removed. r11 at
subscription SHA-256
`e904c660ff87b7dfe1e0f5ff2b8fda49186a330df1abf7c02f562bea7ddcba7f`
passed 2,837 units across the eight owner files. Its CLI audit selector isolated
the separately retained 33 announcement units while the known default-cleanup
RED awaited the Collection-state repair. This is not a full-owner or PR-ready
claim. Scoped source and oracle ESLint passed. The integrated TypeScript check
reported the then-in-progress cleanup oracle's type errors. `pnpm lint:changed`
ran but could not compare the shared scratch clone because it had no `main` or
`origin/main`; no changed-lint or budget verdict is inferred.

Acquisition-local cancellation permits removing the listener's attempt and
pending-membership condition too. An old listener only marks its captured
physical record, never a replacement record. The listener still ends at
settlement, and queued settlement still checks current replay/attempt identity.
The resulting subscription source SHA-256 is
`adf85debf3c76a9c9afc254ba247c8cb52f0cd81f248e3ea5eea0f0b954036c5`;
its fresh validation remains pending at this record. The standard exact-AST
supplement at the preceding `97b3fbed...` source rejects both marker boolean
flips (`M264`, `M276`) and the coverage unary flip (`M326`) at `settled`.
Authored marker-deletion and whole-if-deletion experiments remain separate
from these exact AST identities; no approximately matching key receives credit.

The current-source snapshot deletion also fails the existing
`deferred-successor` comparison at `deferred successor resumed`. r10's temporary
readiness-row projection rejected it as well, but was unnecessary for the
primary owner's judgment and was removed. Readiness retains its separate
source-status, subscription-status, work and caller projection. A miss in the
intentionally narrow fast audit selection is not relabeled a primary-oracle gap.

Two local follow-ups await permitted execution. The announcement projection
accepts either application or cleanup's documented `AbortError` abandonment
of the source receipt; neither permits the original invalid status-transition
exception. That receipt judgment is separate from replay publication. The
`subscription-reentrancy.replay-lease` grammar crosses loader retention,
unsubscription, demand release and source cleanup while an existing demand
reacquires. Its exact option-identity ledger observes the returned acquisition's
release obligation and replay completion. It targets the physical-return fence
and release that survived the broader four-owner supplement. These are draft
coverage claims until baseline and exact mutation comparisons execute.

## Source compilation receiving gaps under investigation, 2026-12-01

The next `processSource` pass has no production edits at this checkpoint. Its
expanded primary oracles are prepared locally; their normal campaigns and RED
results await the separately requested authorization to resume task-source
uploads to the existing remote runner. Formatting and TypeScript parsing are
not runtime evidence.

Two approved, isolated cache probes distinguish the missing receiver. Separate
outer QueryRef roots share one structured child IR and one QueryCache. A single
root and the repeated roots each read the source value once. Removing lineage
lookup or the equivalent-query decision makes the repeated roots read twice,
while the single-root control remains at one. This observation now feeds the
existing projection/cache-work owner; the probe itself supplies no named-law
mutation credit until that owner runs.

An independent hidden-alias probe also disproves a proposed invariant shortcut.
Two union branches can expose distinct QueryRef aliases while each hides the
same leaf alias over a different Collection. Successful compilation and actual
weighted graph output retain both rows, although the flat alias map contains
only the later Collection and the main Collection ID remains the first one.
Consequently a successful child can have no alias for its main Collection ID.
The `innerAlias !== undefined` guard cannot be removed on an always-mapped
premise. The source-binding grammar now includes this receiving shape, binds
physical inputs by the SourceIds of the exact compiled IR, and checks that every
emitted binding value is valid while permitting harmless extra aliases.

The follow-up hidden-leaf receiving probe uses two cold on-demand Collections
and one eager parent. Distinct exported aliases A/B each hide the leaf alias
`row`. Both union forms, with and without one extra QueryRef boundary, acquire
both sources once and preload the exact children `[10, 20]`; rows belonging to
another parent stay excluded. A top-level correlated QueryRef supplies the
include's required equality. The first draft placed that equality only inside
the hidden branches and failed include admission, so it supplies no execution
evidence. The corrected tiny probe bundles the current worktree's single IVM
module; source, output and log are
`/tmp/db-final-query-hidden-leaf-v246.{ts,cjs,log}`. This is a four-cell
diagnostic acquisition witness, without a generated-law or transfer-cost claim.

A separate tiny local graph probe identifies a value-transparency problem.
The accepted scalar builder can return nested `IR.Value` literals. At total
literal depth three, the child compiler emits one Value instance; FROM source
extraction turns it into its payload, while JOIN source extraction keeps the
instance. Total depth four similarly loses one extra layer only through FROM.
The probe imports the current worktree's IVM source for both graph and compiler;
an earlier packaged-IVM mismatch was a setup failure and is not evidence.
Current unwrap depth is not the oracle law. The constant-expression rule returns
its exact authored payload, and QueryRef transport does not reinterpret data.
The new `subquery-user-value.literal-transparency` registration therefore adds
source-field Value-instance data, explicit literal payloads, opaque references
and IR-shaped plain-record controls across scalar, FROM, JOIN, selected-field
and source-spread receivers, including public Collections. Its expected result
comes from the authored payload reference, with update/removal/reentry cuts.
The generated RED gate and any resulting select/finalization/source repair are
still pending here; no narrower data exclusion or mutation allowance is made.

### Executed source and payload evidence

The upload restriction above was subsequently lifted. The following runs use
the existing Arca runner with one test worker. They supersede the pending
runtime status above; the complete `processSource` mutation result remains
open until the recursive acquisition repair and final census finish.

**Law.** Constant evaluation returns its authored payload, and a source field
returns its stored value. QueryRef transport and projection do not evaluate
that data again. Source spreads copy own enumerable properties. These are
existing constant-expression, JavaScript spread and public-surface contracts;
this repair changes enforcement and implementation, not the product laws.

**Reach.** The generated payload grammar crosses explicit Value-instance data
at depths one through four, opaque instances and IR-shaped plain records with
exported scalar, FROM, JOIN-field and field receivers, and public field and
whole-source spread receivers. The final grammar retains these cells and adds
exported/public nested spreads with an authored non-enumerable own field.
Every cell has five fresh constructed builders, a retained builder obligation
through `resolve`, and a missing-state calibration for each builder. Fixed and
random campaigns each execute all builders on five randomized bases. Literal
expressions do not claim a spread receiver that never evaluates the literal.
The ordinary generated arbitrary enforces the same exclusion.

Every receiver checks initial membership, update, removal and reentry. A field
or spread update uses a separately authored payload object; constants keep
their original payload. The observer retains signed support per actual
payload identity, partitioned by forbidden hidden-field presence. It cannot
cancel two different wrong payloads into a false green. Independent review
found and prompted these reach, identity and update repairs before the final
oracle was accepted.

**RED.** The v232 unchanged-production gate ran the normal fixed/random
campaigns with
`vitest run tests/query/subquery-user-value-oracle.test.ts -t literal-transparency --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false`.
It produced 723 failures at the named `data payload` comparison and 526 passes.
Opaque and IR-shaped controls passed. The source pins in
`process-source-v232/source-sha256.txt` include `joins.ts`
`c864b31d4f89de2f73ae6c9cdc03e4c5f9b5f56bda7b41a604d7be048df9d35c`,
`select.ts`
`2c558db5a723e947bdb15a77da2944937faf05b7e32e3ebaff6529bb1b6fda5a`,
and `index.ts`
`d2fc983872c8c45340963135e74030d678d770aa2891060be8f634f350da3192`.
Before production edits, the cache/binding gate passed 994 units, the first
neighbor gate passed 2,056 units, and the recursive neighbor gate passed 1,646.

**GREEN.** Removing the extra data unwraps in source extraction, finalization,
selected fields and spreads passed the whole payload owner: 1,261 units at
v235, then 1,501 with the additional nested-spread controls at v240. Eight
neighboring owners passed 7,083 units on the coherent v235 snapshot. The v234
neighbor attempt was a setup failure: it uploaded a newer compiler requiring
`SelectedPropRef` without the corresponding IR definition. Restoring the exact
pre-edit snapshot and applying only this repair resolved it. No expectation
changed. Scoped lint and the three changed owners' TypeScript program pass at
v242.

**Mutants.** v236 separately reintroduced each original reinterpretation.
Finalization failed 363 units, field projection 362, source spread 121 and
FROM extraction 122, each at the named `data payload` comparison. The same
run rejected missing cache lineage and missing equivalence admission with 18
`cache work` failures each. Invalid unconditional and OR-based alias remapping
each failed 202 `exported compiler bindings` comparisons.

The first complete AST census of the two changed select functions found 14
sites: 12 killed and two gaps. One gap was the non-enumerable source property
that the nested-spread controls now observe. The other was a duplicate alias
assertion in private `processNonMergeOp`: `addFromObject` validates every key
before producing these operations, so the redundant assertion was deleted.
The v240 complete function census, including nested functions, kills all 13
remaining sites, with no gap or crash, at seed 2326. The selected source hash
is `960de8a8993ce7c1e6c99f36747bedf6433d19f10ad6372a64ad0fbdfed945bb`.
All 12 prior semantic kills remain killed: nine retain exact framework keys;
three `defineSelectField` keys changed only because formatting removed a
trailing argument comma. Their same arithmetic, deleted-call and
undefined-value edits are killed in the final census. This is not an
equivalent-mutant allowance.

**Limits and review.** These results cover the named controlled eager source,
compiler drains and actual core live-query Collections at four settled cuts.
They make no provider, framework, includes or arbitrary schedule claim.
ORC-001–007 and ORC-009–010 are enforced by the stated contracts, independent
authored-reference judgment, shared driver/check, generated grammar,
calibrations, dual campaigns and cleanup wrapper. ORC-008 adds no stateful
reference model: the expected support sequence is a four-cut recomputation.
ORC-011 has no remaining named shared-model semantic hypothesis: expected
payload identity is authored before production runs. Exported and public
receivers supply boundary evidence, not independent policy models.
ORC-012 is this source-pinned record. ORC-013 is distinguished by adjacent
literal depths, opaque/plain-record controls, changed payload identity and
visible/hidden spread fields. ORC-014 makes no real-provider transfer claim.
ORC-015 retains every builder's named obligation and calibrates missing reach.
ORC-016 keeps fixed regressions and wrong-observation controls inside the same
model, driver and comparison.

Artifacts live under
`~/work/db-replay-census-retry-results-1130/process-source-v{232,235,236,240-select-census}`
on the private runner. The `processSource` predicate-export guard and recursive
static acquisition cells still require their final evidence. No survivor
allowance is recorded.

### Residual predicate receiving distinction

An always-export positive control passed 9,122 units across ten owners. A
separate compiler probe nevertheless found a legal discriminator. A joined
source with ordinary `n >= key` and residual `n <= key` exports both bounds.
Its optimizer-created child wrapper contains only the ordinary bound.
Unconditionally exporting the child's map overwrites the complete predicate
with the weaker one. The graph still returns the correct middle row, so a
final-row-only comparison misses this restriction loss. The v243 probe
records both exported predicates.

`query.compiler-source-predicates` supplies the missing receiving judgment.
Its independent model admits only the middle of three adjacent numeric rows.
The independent expression evaluator observes the compiled predicate's
admission set; a separate accumulated weighted graph snapshot checks rows at
the initial drain. Upper/lower residual bounds cross an optimizer wrapper and
authored same-alias/renamed QueryRefs. Five fresh builders per cell retain
their required state through resolve, with a missing-state control per
builder. At v244 all 126 units pass unchanged production. The always-export
mutant fails 33 at `source predicate`, while its final rows remain correct.
This is a bounded `CompilationResult.sourceWhereClauses` judgment, not a
minimal-remote-transfer contract or a real-provider claim.

Independent source review found the alias fallback redundant for real compiler
paths. `mapNestedFromQueries` records every surviving authored QueryRef,
including both union forms. The optimizer's new wrappers preserve the source
alias and binding. Predicate export now tests authored lineage alone. This
removes the redundant alias comparison and its optional access without
removing the residual-predicate protection. The full-function census and
coherent neighboring checks are the remaining evidence at this checkpoint.

### Final source-function census

The final canonical-source run is
`process-source-v257-final-census/results/results.jsonl`, run ID
`4f8a229bd15c`, seed 2326. It selects every AST mutation site in the three
changed functions, including `processSource`'s two nested functions. All 52
sites are killed by named oracle comparisons, with zero gaps, crashes or
unowned sites. The four-owner baseline passes 6,426 units; its repeated
unmutated runs report zero nondeterminism.

| Function | Sites | Named-law kills |
| --- | ---: | ---: |
| `joins.ts#processSource` | 39 | 39 |
| `select.ts#mergeSourceFields` and `select.ts#processNonMergeOp` | 13 | 13 |

The exact source hashes are `joins.ts`
`7f24b788ab22a8a38eea1eac22257be8dc23ed20f441436166340f7dcaa5ddc7`
and `select.ts`
`960de8a8993ce7c1e6c99f36747bedf6433d19f10ad6372a64ad0fbdfed945bb`.
The run starts from the complete canonical root330 source snapshot and applies
the final source-admission refactor. Its owners are the distinct/source
compiler owner, subquery payload owner, alias-shadowing owner and context
transport owner. The context owner retains its earlier kill for a missing
inherited-include descriptor; omitting that owner from a narrower diagnostic
selection had hidden the existing judgment.

Descriptor admission shares the concrete-source switch arm and consumes
`requireCollectionSource`'s returned Collection for every diagnostic, binding
and result ID. A descriptor still throws before input lookup or alias writes.
This removes both an unreachable return value after an always-throwing call
and an intermediate guard whose unconditional form had no effect. Neither
survivor received an allowance. Independent source review accepted the shared
admission boundary; final lint and scoped types pass at v258.

The coherent neighboring run v248 passes 9,488 units across ten owners. The
165 recursive static-acquisition units were excluded from that diagnostic
because their separate repair was still in progress; the acquisition owner
records its subsequent RED/GREEN evidence separately. This exclusion supplies
no whole-cluster closure claim. v253 passes both changed primary owner files
with 5,084 units and scoped types. The later all-builder calibration expansion
passes 2,968 focused units across three files with scoped lint/types, as
recorded by the independent reviewer. Those changes only add missing-state
controls; they change no model, history builder, production driver or check.

The selected functions have no remaining mutation gap. This bounded result
retains the previously stated provider, framework, scheduling and value-domain
limits. It does not claim a universal proof from a finite campaign.

### Static include acquisition across QueryRefs and result unions

**Law.** A directly loadable include combines its correlation demand with
the source's static predicate. A keyed request follows the stored field and
lexical source that supply the child correlation. An authored source window
applies before exterior correlation. The existing Identity, Physical planning
and work, and normative work sections of `live/ARCHITECTURE.md` authorize
these observations.

**Reach.** `includes-work.static-predicate-acquisition` crosses equality and
a conjunctive lower and upper bound with ten source shapes. The same-alias
and renamed QueryRefs preserve the underlying filter. Result unions exercise
an empty branch, a second branch with a different correlation field, a
renaming projection over the union, a computed field, and an authored branch
window with and without a matching selected row. The include's own window
selects after its correlation applies. Each campaign runs 25 constructed draws
per predicate and source shape. The driver checks public children and the set
of served source keys after preload. The model allows any subset of the eligible work on opaque
and bounded branches, provided the public rows remain complete.

**RED and GREEN.** The initial expanded oracle failed 152 units before the
recursive acquisition repair. The projected-union extension exposed 32 more
failures on the interim repair, which still confused the wildcard spelling
of a result field with a lexical binding. With the final served-key comparison,
the original production snapshot fails 212 units, including the clean runs
required by calibrations. The repaired production passes 325 units and then
405 after adding the bounded-match and directly correlated window contrasts. A wider
coherent snapshot passes 2,758 neighboring and owning property units across
seven files. Runs use `vitest run tests/query/includes-work-counter-oracle.test.ts
-t includes-work.static-predicate-acquisition --maxWorkers=1
--coverage.enabled=false --typecheck.enabled=false` and seed 2326 on Arca.

**Mutants.** Resolving only the union's first branch fails 62 units. Reusing
the first branch's raw correlation field for the populated peer fails 62.
Pushing demand through an authored source window fails 32. Reports are under
`~/work/db-replay-census-retry-results-1130/lazy-static-resolver-v4-controls`.

The neighboring cold-join oracle also exercises a wrapped source union and
an explicit unqualified IR operand of a bare result union. The latter names
an input field even when the final projection uses the same name for a
different value. The window-boundary owner passes 432 units, and resolving
the bare operand through the final projection fails both selected Collection
and Effect histories. See `lazy-static-resolver-v6-controls` on Arca.

The nested window publication driver releases a held middle-source response
whenever the window move starts one. A QueryRef or union can already have its
middle rows or acquire them for that move. The driver checks the prior public
page and pending receipt at any observed held middle cut, then retains the
required held leaf and final applied comparisons. Reinstating the former
warm-middle premise fails four targeted units on repaired production. Core
window replay passes 77 units and the real Query DB receiving file passes 306.
The combined DB test TypeScript program and scoped ESLint pass in
`~/work/db-replay-census-retry-results-1130/lazy-routed-window-receiver-v9`.

**Limits.** The provider applies the authored request predicates to a finite
set of controlled rows. The check counts served keys once and establishes
neither wire deduplication, remote query plans, nor framework timing. The full
changed-function mutation census is tracked separately.

### Cold source-union fallback keys

**Law.** Keyed acquisition preserves every candidate that can match the
authored join. A `coalesce` key can qualify a row whose stored field is absent.
The live-query guide's compound join conditions and the architecture's
identity and work laws authorize the same comparison for an eager or cold
source.

**Reach.** The cold join model uses a candidate with an absent fallback field
and an eager matching key. Constructed histories drive Collection and Effect
with direct and joined source unions, then obtain the fallback from a literal,
a QueryRef projection, or an earlier joined source. The reference relation
computes the matches from the authored rows. Separate seeded controls retain
the eligible stored operands and authored limit, offset, and `findOne`.

**RED and GREEN.** The unchanged planner fails ten units for raw and joined
source-union literal fallbacks. Treating only those literals as opaque still
fails ten units for projected and earlier joined fallbacks. Both failures omit
the candidate with an absent raw key at `cold join result`. The full repaired
window and fallback owner passes 564 units at seed 2326. The planner can
narrow a source-union field when the key alternatives use that branch's rows.
Overlapping projected references and fallbacks that need other rows use eager
acquisition. The commands run `cold-join-reconciliation-oracle.test.ts` with
`-t cold-join.source-window-boundary --maxWorkers=1`.

**Mutants.** Allowing a non-null literal fallback fails six units. Narrowing
an outer computed QueryRef key fails ten. Allowing a fallback from an earlier
join fails four. Treating two co-present fields of one derived branch as
independent targets fails four compiler-receiver units. The controlled runs
also pass the held static-parent owner (69 units) and the real Query DB
receiving file (306 units).

The current resolver census kills all 136 selected sites. Report
`709a88da4726` kills all 87 sites outside `getTargetsFromExpression`, including
seven join-demand anchors. Report `a04f71ad7640` kills the 49 sites in that
helper's current body. The other function bodies match byte for byte across
these runs. The resolver file SHA-256 is
`15f9c32d7d78e2accf0a71b99c2f587b958480b803871e504c2392293fd8a84e`.
Three redundant literal `false` values became bare returns in the
short-circuit traversal. The associated missed-guard faults still fail the
raw target oracle. `followRef` kills all 80 sites. The complete replay kills
79, and report `647b94f830af` kills the remaining projected whole-row alias
anchor. The audited function body matches the current source. The final
helper run passes the DB test TypeScript program and scoped ESLint.

**Limits.** The cold fixtures model finite request predicates and initial
acquisition through Collection and Effect. Their comparison judges returned
rows and the candidate request for stored operands. It does not establish
arbitrary provider ordering or framework settlement.

### First-source identity and routed union fields

**Law.** Both union forms inherit the first source Collection's default
string collation. An empty alias is a legal lexical name. An explicit
projection can read each authored branch field after it receives a route.
The live-query guide's two union forms and the architecture's ordered
requests, identity and route-context transport sections supply the authority.

**Reach.** `includes-context-transport.union-first-source` crosses the two
union forms and ordinary or empty first-source aliases with branch order and
sort direction. Opposed source collations distinguish the first source from
the remaining source. `includes-context-transport.union-branch-descriptors`
crosses enumerable and nonenumerable authored fields with an enclosing
parent route. The receiver projects each field by name at the public
Collection or correlated inline include result.

**RED and GREEN.** On compiler source `f871a8f17cf7a8349b2bf853a47f7eacbf0752e4d20caf501b7859b21bdf91fd`,
the empty-first-alias source union fails 30 units at `ordered labels`,
including the associated calibration clean runs. The result-union and
ordinary-alias cases pass. Capturing the main declaration when the first
pipeline branch is installed passes all 165 units on `58e53d5350d4ed4e90117ea51eec1b8f2d7f1affd908d0b9e3f677e8f18ce3ec`.
The routed nonenumerable field fails five units at `outer projection` on
unchanged production. A scratch descriptor-preserving shallow clone in
`attachRouteMetadataToResult` passes all 21 descriptor units and 1,843
neighboring union, payload and replay-window units. The scratch result also
checks the repeated route attachment through QueryRef extraction.

`query.routed-result-copy` constructs 25 route-fact and payload-shape crossings
in both seed campaigns. It checks exact field descriptors and prototypes, zero
authored getter calls, unmodified inputs, reference leaves, and discovered route
facts. The applied helper SHA-256 is
`5e9c41f03ad8101d56f21af3ff48b42b16bdc4de521142616772c4843d23fd26`.
With the original spread restored, Vitest fails 24 units at `routed value` and
`outer projection` across the direct and receiving owners. The repaired
fixed-seed CLI baseline passes 248 units from the public copy and route
transport owners. Its exact seeded gap report `fe8c0219a0bc` kills all 19
current helper sites with zero crashes and gaps.

`query.result-union-alias-diagnostics` exercises Error 132 through the
exported compiler in development, production and a process-less host. Its
53 units compare exact message and class against the documented site and
code-line format, carrying ordinary, empty, quoted and multiline aliases.
The diagnostic-only mutation report `20c183fab46c` rejects all error-message
faults. Duplicate input alone cannot distinguish always rejecting a branch
or stepping past the end of a valid union. The complete census includes
the distinct-alias and normal result-union owners for those sites.

`includes-outer-join-route-work.main-correlation` preserves the joined-source
growth cases and adds irrelevant main-source growth with eager Collections.
Each of six states reaches five generated histories per campaign, crossing
RIGHT and FULL joins with on-demand or eager joined growth and eager main
growth. The receiver verifies that the irrelevant eager rows are installed,
recomputes the public result at preload and four main-source writes, and
compares assembled parent routes. The direct input stays available so only matching
main rows enter each selected parent route. The unchanged compiler passes
all 29 units. Exact report `d4efe0d4289e` rejects removal of the direct-source
`input` field. The equivalent source edit fails 14 units at `preload` across
fixed and fresh seed campaigns, including calibrations whose clean runs fail.
Joined-source growth exposes the extra route assembly while the eager
main-source cells remain green. Direct replay of seed `2326` and path `0`
reproduces one preload violation for `right/eager/anchor`.

The source-form union keeps each lexical branch namespace and the first
branch's Collection identity. Its correlated branches attach parent route
metadata to their rows before the outer stages run. The single alias that
it returned was unused, so its removal also eliminates that mutation site.

On compiler SHA-256
`0f9f637e4a9af64d44aefcd1e217bf80f0dc5507ce7c841f8a9f1edf74837fe3`,
exact report `189ec531e70f` passes 4,000 clean units across all seven
owner files and kills all 119 sites in the two function bodies, including
their nested functions. The prior same-seed provisional report killed 118
sites. The current run keeps those kills at 109 unchanged stable keys and
nine keys re-anchored after the alias field was deleted. The retained site
without a prior kill is the direct-input omission. The alias-field omission
is the only removed site. Capture uses the existing isolated matcher guard
described above and retains the entire virtual-row owner file so its
suite-level reach assertions run.
A follow-up uses the native `actual` and `expected` fields for work violation
details. Report `5fe3684adf5c` retains the direct-input kill and all 29 clean
units. The scoped TypeScript program and lint pass.

**Limits.** The controlled eager sources and both query relations are finite.
The process-less fixture runs the native compiler with the Node global
temporarily absent. Packaged browser bundle shape is covered separately.

## Current subscription lease and queued-replay evidence, 2026-12-01

Subscription source SHA-256
`75d3297888555fb76deec5b7f91ae8e72e169d435fc9b423cb97bad1d4258e94`
retains the physical-return ownership fence, exact release obligation and queued
replay-identity fence. The latest cleanup detaches an obsolete returned demand
unconditionally inside that ownership fence. The removed equality condition
cannot authorize stale publication; the fence still releases the captured
physical acquisition before returning.

**Law.** The shared lifecycle grammar and exported replay-completion contract
separate logical demand, physical acquisition and sync-run ownership. Loader
reentry can retire an owner before its acquisition returns. Its accepted lease
still needs its exact release. Queued setup cannot acquire or release for a
successor replay. A parked caller follows the current replay across another
reload; an obsolete replay's AbortError decides nothing about that caller.

**Reach.** The `replay-lease` property constructs retention, unsubscription,
demand release and cleanup; each state reached five histories per fixed/random
campaign. `queued-replay` constructs retention and cleanup/restart from replay
notification; each reached five per campaign. The existing parked-reload owner
adds five randomized repeated-reload builders, each reaching its state five
times per campaign. Fresh objects keep each builder's reach obligation, and
bound missing-state calibrations use the shared comparison.

**GREEN.** The selected three properties pass 177 units with Node, both the
reseeded and fresh unseeded campaigns. They also pass 177 units with the default
jsdom environment after local dependency resolution was repaired. The three
changed subscription owners' focused TypeScript program checks 437 files with
zero diagnostics. These local checks use Vitest 4.1.12, fast-check 4.10.2 and the
public pinned oracle framework. The cached framework's empty peer directory was
linked to existing local peers; no dependency manifest, lockfile or override
changed. Default jsdom additionally uses the local resolution hook
`/tmp/db-replay-local-jsdom-peer-1201.mjs` for the installed jsdom 27.4.0.

**RED and mutants.** These extensions expose missing oracle distinctions, so
unchanged subscription production is the green control. Exact instrument edits
against the complete current source fail the named comparisons:

| Instrument edit | Violations | Checkpoint |
| --- | ---: | --- |
| M226, stale-return `!isCurrent()` forced false | 8 | `held` |
| M229, returned `releaseAcquisition(next)` call removed | 8 | `held` |
| M209, always forward the superseded AbortError | 17 | `resumed` |
| M194, queued replay identity condition forced false | 5 | `held` |

The first three have a 177-unit control; M194's narrower control passes 13.
Metadata comes from the pinned framework's instrumenter and stable-key
assignment over the whole source. A Vite pre-transform checks the exact source
and original slice, applies one edit, and records the actual mutant ID and full
mutated-source hash. No production file is edited by these runs. Exact plans,
application witnesses, configurations and logs are retained in
`/tmp/db-replay-local-exact-current-results-1201` and
`/tmp/db-replay-local-queued-latest-exact-results-1201`. Earlier authored edits
remain distinct from these exact AST identities.

**Limits.** The evidence is for controlled direct Collection subscriptions. It
does not establish provider or real-browser behavior, notification multiplicity,
query readiness, or arbitrary ordered cursor recovery. The current default
jsdom announcement run retains four failures: three campaign units report
`CollectionStateError` at `held`, and the bound cleanup calibration correctly
refuses its already-failing clean run. The other 29 announcement units pass.
This reproduces the separate automatic-ready tail defect after cleanup; it is
not a completed Collection-state repair. The complete subscription-function
mutation inventory remains open, and no allowance or PR-readiness claim follows.

### Local integrated validation and cleanup-owner RED

The default-jsdom eight-owner command from r11 now runs locally at subscription
SHA-256 `75d3297888555fb76deec5b7f91ae8e72e169d435fc9b423cb97bad1d4258e94`.
It passes 2,896 tests in 210.97 seconds. Its explicit selector
`^(?!.*subscription-reentrancy\.replay-announcement)` isolates all 33
announcement units; the separate announcement run's retained RED above still
applies. The log is `/tmp/db-replay-local-eight-owners-1201.log`.
`pnpm_config_verify_deps_before_run=false pnpm lint:changed` completes with exit
zero. The environment setting preserves the local dependency overlays; an
initial command without it stopped at pnpm's noninteractive reinstall prompt
before linting and is not a lint verdict.

Independent review found two setup defects in the new cleanup owner. Its
normalizing `.map` had no unmapper, so the pinned framework rejected its fixed
history at registration. It also awaited `onTruncateReplayStart`, which ordinary
cleanup/restart never emits. The local repair supplies a typed unmapper that
rejects the excluded shapes, and waits for the new run's subscription-ready
event. That event records its rows and pending barrier for the shared check;
readiness is not inferred from a microtask drain. Optional prior values remain
observable as incoherent updates rather than throwing from the recorder. The
receipt violation now uses the framework's typed actual/expected detail shape.

The repaired owner is pinned by oracle-file SHA-256
`3e225bfe0b3bda0b04074ed98e5777df2aa556dd41a08e9261f204791896f8cc`.
Production `state.ts` remains unchanged from HEAD, SHA-256
`4c0711fe51a441713864cf1bf62705fbebe9a80d67f63f45c4b24519139fb35e`.
The normal fixed/random campaign declares sixty shapes, with five randomized
builders each. The default-jsdom command
`vitest run tests/truncate-readiness-oracle.test.ts -t 'truncate-readiness\.cleanup-reentry' --coverage.enabled=false --typecheck.enabled=false --maxWorkers=1`
completes with 846 failures and 366 passes. Of the failures, 562 campaign units
report the named `returned receipt` violation; 284 bound calibrations refuse an
already-failing clean history and supply no mutant credit. The forty retained-run
campaign units pass. The other 326 passes are calibrations. No timeout or
registration failure is counted as product RED. The final capture is
`/tmp/db-cleanup-tail-local-v5-final2-1201.log`.

An immediate truncate-callback cleanup reports `CollectionStateError` instead
of application or cleanup abandonment. A synchronous terminal restart reports
`applied` even though the callback entered before the complete replacement's
rows, metadata and source events were visible. These are distinct rejected
observations under the existing receipt law; no receipt contract was revised.
The exact event tuple remains available in the failure. The focused four-owner
TypeScript program checks 438 files with zero diagnostics, and scoped cleanup
owner ESLint passes. The state repair, its neighboring-law validation and the
full changed-state-function mutation census remain pending.

### Cleanup receipt carriers before the production repair

The cleanup oracle now also records the raw commit receipt carrier before any
await. `ARCHITECTURE.md`, “Source cancellation and applied settlement,” states
that already-visible active transactions return literal `true`, while a causal
queue keeps a promise receipt. The synchronous initial-result cut explains why
this distinction matters to a source consumer. Independent review confirmed
that this is an existing contract, separate from Collection status and eventual
promise fulfillment. This adds enforcement, not a new receipt policy.

The initial active-run commit and independent followup must return `true`.
A successor committed from the synchronous terminal-cleanup callback is still
inside the preceding queue drain and must keep its promise receipt. An abandoned
transaction keeps a rejected promise even when cleanup rejected it synchronously.
The oracle records these carriers separately from applied/AbortError outcomes;
its calibration rejects an asynchronous carrier for an already-visible active
commit. It keeps the separate ungated source-event observer and the acquiring
subscription's replay replica, so a source receipt does not wait for a larger
subscription replay barrier.

On unchanged production state SHA-256
`4c0711fe51a441713864cf1bf62705fbebe9a80d67f63f45c4b24519139fb35e`
and sync SHA-256
`12120489cabc124acd52a4ed690fce1ddd903602c8cda373b910f9fa744b4697`,
the revised owner SHA-256 is
`df84fa3e3bb90bddde983f5825f9afeaebbf98319f995b6cfa4e6bfadf18dc47`.
Its complete default-jsdom owner command (without the property selector) finishes
in 3.15 seconds with 846 failures and 414 passes. The existing cleanup receipt
RED remains; the retained-run controls and earlier readiness properties pass.
The four-owner focused TypeScript program checks 438 files with zero diagnostics,
and scoped ESLint is clean. Logs are
`/tmp/db-cleanup-tail-local-v6-red-1201.log`,
`/tmp/db-cleanup-tail-local-v6-types-1201.log`, and
`/tmp/db-cleanup-tail-local-v6-lint-1201.log`.
The normal 20-run budget, campaign seed 2326, sixty declared shapes and five
constructed histories per shape remain unchanged. No production edit or
mutation-closure claim is included in this pre-edit evidence.

### Correlation diagnostic host boundary

The existing development-only diagnostic decision and frozen catalog govern
`SubsetDemandController.warnUnoptimized`. A correlation fallback must admit
the same demand in development, production, and a host without `process`.
Only development emits its index advice. This extends enforcement of the
existing law; it changes no product expectation or production code.

`includes-work.correlation-index-diagnostic` now varies the host mode at the
real subscription's synchronous fallback callback. It records that callback's
actual host mode, every warning it emits, the two provider requests and the
settled include rows. The independent model predicts warnings from host mode
and index applicability. Five fresh constructions for each quiet mode carry
their required reach into the generated comparison. Every construction has a
missing-reach control; leaked-warning controls challenge both quiet modes.

On controller SHA-256
`5b8f88c879b0087dd5b096ca691ee5a8bf88b8d1b7fcd67ac509a630a7384ac6`
and oracle SHA-256
`114e94ea5ced430d9882741ee20eaf6b29c387a019550b56fd5b3b9dfd30385d`,
the seed-2326 target passes all 268 checks. Each quiet state reaches 25
constructed histories in each fixed/reseeded campaign, plus one generated
history in each campaign. The exact generated mutation changes the warning
guard's `&&` to `||`; it fails 18 checks at `synchronous admission failed`.
Its complete mutated-source SHA-256 is
`c99e156fca2b87f3aae6e619f33d044d213ff4015e084960d674763569e4182e`.
The pinned mutation metadata and full source hash identify the exact site;
an authored deletion supplies no substitute credit.

The complete owner has grown to 943 checks. This snapshot passes 851 and
reports 92 neighboring recursive static-predicate violations at `applied`.
Those failures remain open; this target result is no whole-owner or cluster
closure claim. Scoped ESLint passes. Its scoped type check reports the missing
`expected` detail in a separate window-admission comparison; the shared file
subsequently supplies that detail, but that later edit has not been credited
with this snapshot's results. Final owner validation remains required.
The host control supplies a component receiving witness, not a bundled-browser
witness or provider-transport proof. The target retains its eight-run budget.

A subsequent normal fixed/random target run on oracle SHA-256
`5e0b637146a9ab3df2854180e004fb77bca8b52b9ec44c493b3ed51f00c0ee32`
passes the same 268 checks, with clean scoped ESLint and TypeScript results.
On the same controller pin, forcing the warning guard's condition to `false`
produces 34 failures at `keys settled`: production and processless fallback
delivery emit warnings that the contract suppresses. The exact generated
mutation's full source SHA-256 is
`799df63ef5c84a837482214eafaf7fdb6f7a1c6cbfc6fca1e261555292d72bf4`.
This supplies the adjacent warning-leak rejection as well as the earlier
processless admission rejection. The separate recursive-acquisition full-owner
RED remains open.

### Cleanup continuation repair and empty-restart optimistic settlement, 2026-12-01

The run-identity receipt shortcut in this first candidate was superseded by the
transaction-outcome correction below after the existing retention oracle found
a legal after-publication retirement that it rejected.

**Law.** Cleanup invalidates its sync run synchronously. A truncate notification
can reenter cleanup before the accepted batch's replacement writes, metadata,
source events and readiness have applied. That retired continuation cannot
write or publish into the empty Collection or a successor run. An abandoned
accepted receipt reports AbortError, including when abandonment is synchronous;
it cannot be replaced by literal `true`. Ordinary active synchronous commits
retain that literal carrier. These are the existing cleanup and applied-receipt
laws cited by the oracle, with the independent source-event observation kept
separate from subscription replay publication.

**RED before production.** Arca verifies the same V6 state, sync and owner hashes
recorded above. Its native default-jsdom whole-owner run reports 846 failures
and 414 passes over 1,260 units; focused TypeScript and scoped ESLint exit zero.
The returned-receipt failures are named OracleViolations. The separate
calibration clean-run refusals supply no mutant credit. The remote reports were
retrieved to `/tmp/db-cleanup-tail-v6-red-results-1201/` before either production
file was edited.

**Repair and GREEN.** The state drain checks its existing sync-run generation
immediately after truncate notification. If cleanup retired the run, it releases
the committing flag, rejects the removed batch's receipts with AbortError, and
returns `processed:true`, so the outer drain still applies transactions queued
by a supported synchronous terminal restart. The sync commit shortcut returns
literal `true` for a settled receipt only while its run remains current; otherwise
it preserves the actual accepted promise and its rejection. This adds no queue,
generation, retry or scheduling mechanism. The unchanged V6 owner passes all
1,260 units locally immediately after the edit. State source SHA-256 is
`df9a6f0abc3c686e0ada357622eaee7d4bc88374863cc0a328c4ad4de3c1e5fd`;
sync source SHA-256 is
`a54d24ee0aa9b82e616fc31dd4fc6d22ff480f0027013fdd1a40b611447570da`.

**Enforcement followup.** An empty successor that has made no source commit must
still admit an optimistic insertion and drop its overlay when its handler
rejects. This is the primary optimistic-history model's existing tick-visible
insertion and settlement law. The cleanup grammar now composes that action
before its first successor source commit, checks source and direct-subscription
rows while pending and after settlement, and declares
`optimistic rollback after empty restart`. The existing sixty shapes each
receive 25 constructed hits in each fixed and random campaign. The new state
receives 400 constructed hits in each campaign, plus three fixed-seed and four
unseeded generated hits in this capture. The same 20-run budget and campaign
seed 2326 remain. Missing-state and retained-row calibrations use the shared
comparison. The owner SHA-256 is now
`866a91602a4776e6a38e3d7ec3a7023df0960b4b908ce140cd7345aeb862edac`.
It passes all 1,262 units locally in 1.99 seconds; the focused four-owner program
checks 438 files with zero diagnostics, and scoped ESLint is clean.

**Mutants.** A source-pinned Vite pre-transform applies the actual full-state
AST mutation M633, changing the new guard's committing-flag reset from false to
true. Its stable key is
`src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch:bool-flip:this . isCommittingSyncTransactions = false`.
The mutated source SHA-256 is
`6981f2807cffe1244b28988eba59b89f4d9a350a368097f75371f5619251fae9`.
The complete owner rejects it at `optimistic settled`. Deleting that reset
assignment instead gives source SHA-256
`572265f9e3fcefd25c749cb29ff07d3fc716228df2be2564e0cba517a796d5f9`
and fails at the same checkpoint. Both runs have exact application witnesses,
normal exits with named comparison failures and no timeout. The source-pinned
baseline is green. Plans, configurations, raw logs and application witnesses
are in `/tmp/db-cleanup-tail-v7-local-reset-results-1201/`; the reach summary is
`/tmp/db-cleanup-tail-v7-reach-1201.json`. Independent source review found no
blocker in this bounded one-failed-insertion composition.

**Remaining validation.** The source fix is stable while Arca runs the whole
owner, neighboring cleanup/optimistic/metadata laws, actual Query DB receiving
owners, revert/duplicate/carrier probes and the complete changed-function
censuses. The census covers all 283 current mutation sites in the state drain
and all 203 in sync entry, including its nested commit callback. No full-method
closure, provider guarantee, framework guarantee or allowance follows from the
targeted evidence alone. Real-host retirement witnesses are unchanged.

## December 1: complete ordered-snapshot receiving enforcement

**Law and authority.** `requestLimitedSnapshot` delivers unseen matching local
rows at or after its leading cursor and retains the complete boundary tie.
ARCHITECTURE's Identity section gives explicit undefined bounds the indexed
nullish comparator group; its ordered-request and replay sections separate local
selection, provider demand, applied settlement and public publication. The
method's no-resend contract applies while a replay keeps selections private too.
The frozen error-site messages retain codes 96, 97 and 169. No product law changes.

**Independent model and reach.** The existing lifecycle publication owner adds
`subscription-lifecycle.limited-snapshot`. A sorted authored array determines
local choices; an independent expression evaluator checks provider predicate
masks. The driver compares exact change type, key and row payload on request
return and after settlement, together with provider order, cursor-envelope
presence, finite/unbounded request safety, subscription identity, refetch,
status, result callbacks and original error identity. Fourteen constructed
paths cover absent/empty, numeric/null/undefined cursors, four retirement cuts,
parked demand retaining an old index, two sequential private replay selections,
and the three invalid-input boundaries. Development, production and a browser
without `process` have separate constructions for codes 96 and 97. Each of the
18 constructions reaches its named path five times in each fixed-seed and
unseeded campaign, in addition to 36 generated histories per campaign. Every
construction has a missing-state calibration; each generated output passes the
same reach comparison. Fixed nullish regressions use this same model and check.

**RED.** On unchanged subscription source SHA-256
`75d3297888555fb76deec5b7f91ae8e72e169d435fc9b423cb97bad1d4258e94`,
the extended owner reports native `OracleViolation` at `returned`: for
`minValues: [null]` or `[undefined]`, limit 1, the local callback gives the next
numeric row instead of both nullish rows. The corrected controlled adapter
honors cancellation; the preserved RED has 8 failed and 45 passed units with no
unhandled error. Evidence: `/tmp/db-replay-ordered-request-red-1201/`.
Command, from packages/db:

```sh
TANSTACK_DB_ORACLE_STATISTICS=1 pnpm exec vitest run tests/collection-subscription-lifecycle-publication-oracle.property.test.ts -t 'subscription-lifecycle.limited-snapshot' --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
```

**Repair and GREEN.** Local ties now use the same index's bounded range, so
comparator-equal null and undefined rows stay together. One indexed read already
exhausts its filtered requested count; the duplicate traversal, value extractor,
unreachable full-scan fallback and trailing no-op guard are removed. The ordinary
promise observer already fences cancellation, so the redundant post-result
activity check is removed. A proposed removal of the missing-row filter failed
the new parked history: cleanup clears Collection rows but a caller can retain
its old index. That guard remains, with this generated receiving witness.
The final focused owner passes 81 units. The reviewed subscription source is
`72d9a8cb4ab522506164c6676c32fce249c91e4ec31e787c0aa6ea09dd8f550c`;
the publication owner is
`3c4b4afccd7f38142c232a817f600776d31b2461bd7112c5a48af9ba4b218eeb`.

**Mutants and complete current-method scope.** The fresh AST census covers all
80 current sites in `requestLimitedSnapshot`, including its nested filter.
Run `d4344ddbcd23`, seed 2326, two contexts and one Vitest worker, rejects all
80 through named oracle laws: zero gaps, zero production crashes and no
allowances. The original 51 residual sites were neither waived nor classified
away: retained sites are judged in this current census, and redundant code was
removed. The last survivor deleted the `sentKeys.add` reservation. Ordinary
callback delivery hid it even in the pre-existing selection owner. Two generated
ordered requests inside a held reload replay expose its omitted second selection
at successful publication and kill it. Raw selected metadata, exact stable keys,
source snapshots, native verdicts and logs are preserved in
`/tmp/db-replay-ordered-request-audit-results-final-1201/`; the run script is
`/tmp/db-replay-ordered-request-audit-final-1201.sh`.

**Limits and rubric.** This evidence judges the controlled core boundary with
one ascending numeric index, seven rows, one predicate and bounded callbacks.
It does not establish remote-provider collation, arbitrary overlapping query
windows, framework scheduling or universal correctness. Existing pagination and
ordered-work receiving owners retain those distinct judgments. The model adds
no production state machine; private selection is only a projection of the
existing no-resend law. ORC-001 through ORC-010 and ORC-012 through ORC-016 are
covered by the authority, independent row/mask judgment, legal value/history
axes, direct checkpoints, actual complete-method mutations, fixed/random replay,
canonical vocabulary, cleanup, declared reach and shared fixed comparisons above.
ORC-011 introduces no new second-formulation obligation: no concrete remaining
shared-fault hypothesis was identified. A source snapshot and an AST census
bound the evidence; arbitrary random runs are not a proof.

### Applied receipts after publication and retention-oracle migration

The unchanged retention owner supplied a distinguishing neighbor for the first
cleanup fix. A transaction can finish applying its rows and source events, then
a publication callback can clean up and restart its run before `commit()`
returns. That transaction still returns literal `true`. The first candidate's
`isCurrentSync()` receipt condition incorrectly returned a fulfilled promise.
The full neighboring run found six failures: four fixed reentrant-restart cases
and two generated retention campaigns. A local pre-edit focused reproduction
retains the four native `runRetentionHistory` OracleViolations in
`/tmp/db-cleanup-tail-local-retention-v7-red-1201.log`. The expected literal
carrier was preserved; no retention expectation or receipt law was relaxed.

The corrected state fence records actual abandonment in the transaction's
existing `invalidationError` and rejects its receipt with that error. The sync
shortcut distinguishes that invalidated transaction from a fulfilled one,
regardless of whether a later callback retired its run. The pre-accept error is
sampled separately from the post-accept error because acceptance can invoke
callbacks that abandon the transaction. This also gives TypeScript the two
separate observation points without disabling its conditional rule. There is
no new Deferred state, queue or scheduled rejection.

Final state SHA-256 is
`20a17996b47c41404fd45a4dd4bfeca8ecb27d5c31dbad6499b0153e57e09ca5`;
final sync SHA-256 is
`76abbf8e351fb6ec98276fa5e5753481868852aee125c56d41cfe1dbee538b17`.
The cleanup owner remains
`866a91602a4776e6a38e3d7ec3a7023df0960b4b908ce140cd7345aeb862edac`.
The complete cleanup and unchanged retention owners pass 1,369 units locally
and remotely. The remote script first reproduces the retention RED on the old
candidate, then restores the corrected source while checking that the retention
owner's bytes did not change. Focused typechecking and scoped lint pass. The nine
other cleanup, metadata, optimistic and derived-delete owners pass 1,028 units
on the corrected remote source. Actual Query DB receiving validation is tracked
separately; these core tests do not supply that receiving evidence.

The remote targeted control passes all 1,369 units. Seven wrong designs exit
with named oracle comparisons and no timeouts:

| Wrong design | Reported failing units | Rejected distinction |
| --- | ---: | --- |
| Remove the complete retired-continuation fence | 848 | Incomplete retired transaction reports application or a status exception |
| Restore the old settled-implies-success shortcut | 848 | Synchronous abandonment is reported as applied |
| Swap the invalidation-error comparison | 920 | Applied and abandoned receipt carriers are exchanged |
| Restore the first run-identity shortcut | 6 | Fully applied transaction retired by its callback loses literal `true` |
| Return promise carriers for ordinary synchronous application | 920 | The established synchronous receipt cut is lost |
| Duplicate the actual subscription callback invocation | 1,010 | Direct-subscription delivery and retained replicas become incoherent |
| Remove the retired batch's committing-flag reset | 245 | Empty-restart optimistic overlay survives handler settlement |

The counts include calibration clean-run refusals, which are not kill credit.
The native named comparisons are the evidence that each instrument edit is
rejected. The lossless reclassification keeps the original records and counts
retention violations as well as cleanup violations. The exact invalidation
operator mutant is full-sync AST M200, stable key
`src/collection/sync.ts#commit:binary-swap:if ( ! pendingTransaction . applied . isPending ( ) && pendingTransaction . invalidationError === undefined ) return true~2`.
Its mutated SHA-256 is
`ca543b33a1375b7dab53f94396c2a6e2883663726997b2e346398d234aeb18b2`.
A separate exact state M637 `processed:true` to `processed:false` probe is
rejected at `returned`, with an applied-source witness and no timeout; its
artifacts are `/tmp/db-cleanup-tail-v8-successor-stop-probe-results-1201/`.

The retention owner still had three standalone sample/counter tests and a
manual signed-zero reach hook. These counters were real reach obligations, not
permission to drop their guarantees. The migration preserves their 120 exact
40-history seeded executions as fixed inputs of their existing optimistic
properties, using the same shared model, production driver and judgment. The
100-run budgets, fixed seeds 1902/86103/86104, law statements and reference
comparisons stay. Declared states and randomized constructed histories now
require signed-zero reinsertion, source insertion, present and absent source
deletion, a zero-sign change over an in-flight optimistic row, and a
partial update whose omitted field differs from the authored incoming value.
Every required state has a bound missing-state calibration, including each
co-entered source state separately. An independent review caught the initially
omitted absent-delete obligation before the migrated owner was frozen.

The final migrated owner SHA-256 is
`870096c6ebcb1f4c02c5f22269945c7d2898edfaec1f43d67a16955b8602c926`.
Its complete local run passes 434 units; the focused five-owner TypeScript
program checked 455 files with zero diagnostics on the migration snapshot, and
scoped ESLint passes. A later integrated rerun reports two concurrent
`lazy-targets.ts` compiler diagnostics outside these owners; it is not an
integrated typecheck GREEN.
The forward mapped grammars are unchanged. An independent source-only parity
experiment extracts the old and new retention and partial arbitraries and
compares 100 histories at each of seeds 1902, 86103, 86104 and 2326. All 800
pairs are equal, including signed zeros, and every new raw generated history
passes `canShrinkWithoutContext`. The result is
`/tmp/db-retention-grammar-parity-results-1201.json`. An initial cross-realm
prototype mismatch in that experiment was a fixture failure and supplies no
product or membership verdict; the recorded result evaluates both grammars in
the same runtime realm.

The first frozen after-census owner was
`332f5b3d830f139f72b2e3df177853278c5c40ccc1ad70a8e3e5443e10e839b6`.
The final layout names its unchanged fixed-history arrays before registration,
so budget extraction does not mistake their 40-case fixture construction for
the 100-run generated campaigns. No budget or expected observation changed.
`pnpm lint:changed` now exits zero without a lowered-budget report. The layout
parity capture verifies all 80 full and 40 partial cases, including names and raw
histories, and verifies that every other executable statement and registration
is text-identical after normalizing only those fixed-input declarations.
The capture is `/tmp/db-retention-fixture-layout-parity-results-1201.json`.
The final layout's local native baseline passes 434 units. The active census
clones remain unchanged; carrying their exact kills to this layout also requires
the final native receiving baseline recorded separately.

The final normal run reports these constructed-history reaches; the 120
preserved sampled cases are excluded from the counts. Every state has at least
five randomized builders' required executions in each campaign. Extra hits
come from the generated suffixes and do not replace that enforced minimum.

| State | Fixed-seed constructed histories | Unseeded constructed histories |
| --- | ---: | ---: |
| `sign-only-reinsert` | 25 | 25 |
| `source-insert` | 43 | 42 |
| `present-source-delete` | 29 | 34 |
| `absent-source-delete` | 30 | 30 |
| `zero-sign-edit-over-pending` | 26 | 28 |
| `distinguishing-partial-update` | 25 | 25 |

The independent generated units add 48/48, 66/67, 32/37, 25/18, 10/7 and
12/17 histories respectively. The machine-readable capture is
`/tmp/db-retention-migration-reach-1201.json`.

Two separate immutable checkouts now run the full same-seed state/sync census:
one keeps the exact old retention owner
`d67dbc87a59e9534e7fb536c7fa0691449d940a270aa48cd929c544f9be7ceed`,
and the other applies only the migrated owner. Both pin the same corrected
production sources above and campaign seed 2326. The earlier before-wrapper
missing-helper exit produced no mutation rows and is not a before report; the
hash-verified checkout was resumed with its required helper. Stable-key
kill preservation and full changed-function closure remain pending actual
census results. No allowance or closure claim follows from the local migration
GREEN or the targeted probes alone.

## December 1: ordinary snapshot receiving boundaries and source reentry

The same primary publication owner adds
`subscription-lifecycle.snapshot-boundary`. Its array reference composes a
boolean subscription predicate with a numeric request predicate. Generated
histories distinguish provider order/limit hints from an explicitly bounded
local prefix, available and unavailable optimized-only reads, a successful
index probe from fallback, fallback despite an optimized-only request, exact
original-predicate release, result-callback retirement, explicit repetition,
and refresh of callback rows retained by a failed replay. The latter compares
update kinds and previous values with the source's newer rows. A result callback
that retires the request before an index probe receives no later
`onUnoptimized` callback. Eighteen fresh constructions use independent required
path bindings; missing-state calibrations exercise the shared reach comparison.
The 32-run budget and fixed/unseeded campaign symmetry are additional coverage,
not replacements for these constructions.

The unchanged `requestSnapshot` method passed the initial 57-unit and expanded
73-unit receiving campaigns before its pure simplification. Undefined already
means that fallback is permitted, so the redundant optimized-only false default
was removed. Promise observation owns its abort/generation fence, and the next
ownership check still protects local snapshot evaluation; the duplicate check
immediately after `onLoadSubsetResult` was removed. Local selections retain
the existing sent-key ledger, including selections held privately. The separate
published/private membership conjunct and its local read were removed. The
retained-row exception stays. This changes no product law and claims no newly
fixed ordinary-snapshot defect from a green run alone.

The first focused inventory had 119 current method sites. The receiving
extension rejected 25 of the original 32 residuals immediately. The expanded
property then rejected the remaining meaningful options, fallback and retained
row distinctions; redundant clauses were removed rather than waived. The next
108-site inventory rejected 88 with that focused property alone. Historical
kills for the other sites are not automatically carried forward: repeated
ownership-check anchors change their ordinal keys when a redundant check leaves.
A broad four-owner run passed 1,618 tests, but its owner selection omitted the
lifecycle-history and ordered-window-call owners that judge several of those
sites. That partial run establishes no complete-method closure. It was stopped
when the source-reentry finding below required a new source pin. The final
census must use the actual receiving owners and current method ranges.

**New source-reentry RED.** A stable nested getter in a source subscription's
predicate calls `requestSnapshot({})` while the source batch is being filtered.
The direct callback receives the same insert twice. This happens both with
ordinary subscription tracking and `includeInitialState: false`, and both for a
fresh source insert and an update from a nonmatching row to a matching row.
The getter always returns true; it changes no row or request data. The reference
expects one insert for each newly visible source key. The occurrence recorder
retains duplicates and normalizes only ordering between different keys.
The instrument rejected duplicate publication using either candidate local
membership check, so it identifies a source-filter/publication handoff defect,
not a proof that one candidate ledger caused it.

`subscription-lifecycle.snapshot-source-reentry` supplies that receiving path.
Its four original constructions and four shared fixed regressions use the same
array judgment. The pre-edit grammar RED is preserved at
`/tmp/db-replay-snapshot-source-reentry-grammar-red-1201/`: subscription source
`6e5a0d01df24549a417031b5766579020b834ea49a2b8be9edec497097d31f7d`
and owner
`b2ac7e8e51dee14185c7e757d8c1a0d3bc0f85d36f2464e59ca9b183adc1284f`.
Every fixed receiving trace fails the native `source publication` comparison;
the fixed-seed and unseeded generated units reject the same no-resend law.

Before the boundary repair, the receiving grammar also adds unsubscribe and
cleanup inside that getter. The original no-resend expectations remain
unchanged. A separate retirement projection expects no callback after the
subscription or sync run retires. Cleanup is awaited and its allowed aborted
applied receipt is consumed. Twelve constructed states and twelve shared fixed
histories cover subscription mode × insert/update × snapshot/unsubscribe/cleanup.
Both fixed and random campaigns reject the retirement variants at the native
publication comparison: expected zero callbacks, actual one. In cleanup cases
the public source is already `cleaned-up`, and no setup error or unhandled
rejection substitutes for this failure. The pre-edit evidence is
`/tmp/db-replay-snapshot-source-reentry-retirement-red-1201/`, with the same
subscription source and owner
`da8c076e56a64bf692213d660d2d755a90e824d4d8a93c24c2bcbe41d04650c4`.
The command, from packages/db, is:

```sh
TANSTACK_DB_ORACLE_STATISTICS=1 pnpm exec vitest run tests/collection-subscription-lifecycle-publication-oracle.property.test.ts -t subscription-lifecycle.snapshot-source-reentry --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
```

The source admission/publication owner received these exact pre-edit pins before
changing that boundary. Its repair, GREEN and fresh mutation evidence must
follow this entry. Until then, the source-reentry law remains RED and ordinary
snapshot bug-class closure remains open. No allowance, framework-bug claim or
ignored comparison follows from the targeted green campaigns.

**Sender receiving boundaries, before repair.** The same independent array
judgment now crosses three receiving stages: the nested predicate, a stable
root value getter in production mode, and an earlier direct subscriber's change
callback. This gives 36 declared constructed states and 36 fixed regressions.
The root getter's action is armed only after the adapter has submitted its
writes; admission-time reads retain the same value without performing the
selected action. Every earlier-subscriber construction requires exactly one
actual earlier callback. These controls prevent unrelated early reads or a
missing sender dispatch from satisfying the required receiving reach.

The ordinary insertion stack probe places its first production-mode root read
in `enrichWithVirtualPropsSnapshot`, called by
`CollectionChangesManager.publishEvents`. Cleanup there leaves the source
`cleaned-up`, yet the target gets one insert. Cleanup in the earlier subscriber
likewise permits a later surviving direct subscriber to receive the stale
batch. These are sender failures: predicate-only subscription retirement
checks cannot stop a sender that starts delivery after the sync run has ended.

The full pre-sender-repair primary oracle run passes 187 units and fails 34.
Its eight failing receiving cells are root getter or earlier subscriber ×
insert/update × ordinary/all-future tracking, all with cleanup. Generated,
constructed and fixed histories report the native `source publication`
retirement mismatch: expected no target batch, observed one insert after
`cleaned-up`. Calibration clean-run refusals are not additional kill evidence.
No reach failure, setup error, timeout or unhandled rejection supplies these
RED results. Snapshot and unsubscribe neighbors remain GREEN. The corrected
primary evidence is
`/tmp/db-replay-snapshot-source-reentry-sender-r2-red-1201/`, with sender source
`2824f649107b52a3b24a911b3d3c62baabd5b38f00da083ba51432a8d96551c0`,
subscription source
`2e4913dcf6c8f3c5561e3f863cf4f10408445788bccd2355e4b79305988aeb4f`,
and owner
`4563e9a638fab3f2ca04d2bb7bd94331ebc2f6f6d76de0c260a1ac8cb9091eaa`.
The sender owner received these pins before changing production. Scoped lint
and the focused 409-file TypeScript program pass on this oracle snapshot.
Sender GREEN, neighboring replay GREEN, and fresh mutation closure remain
required. This extends enforcement under the same publication and cleanup
laws; it changes no product contract.

The final pre-sender-repair extension adds cleanup followed by a restart from
the source's public `cleaned-up` status event. This is a permitted restart cut,
after local teardown releases restart admission. The target receives no new
rows from that restarted sync run. The model therefore still expects no target
callback from the interrupted old sender, while the expected source status is
now `ready`. Required reach includes exactly one successful restart. These
twelve additional constructions distinguish sync-run ownership from a fence
that checks only the current public status.

The 48-path run passes 227 units and fails 66: the prior eight cleanup cells
and their eight root-getter/earlier-subscriber cleanup-with-restart counterparts
reject stale inserts. Every generated failure remains a native `source
publication` retirement mismatch; calibration clean-run refusals again add no
kill credit. No setup, reach, timeout or unhandled error replaces the failure.
The source pins above remain unchanged; the expanded owner is
`ef3b2fcb048c410f532b179fbe09f6d65a143f38dc1e39c00115442dfe422d94`.
Evidence is `/tmp/db-replay-snapshot-source-reentry-sender-r3-red-1201/`.
The full receiving requirement and these pre-edit pins were sent to the sender
owner. Scoped lint, ESLint and the same 409-file focused typecheck all pass.

## December 1: direct ordered-read retirement

**Law and authority.** Subscription teardown is one-shot, and cleanup start
invalidates its sync run synchronously. These are the existing Cleanup law 14,
Cleanup/restart and Replay participants contracts in ARCHITECTURE and the
glossary. An ordered request whose predicate retires the subscription or sync
run has no authority to reserve or publish selected rows or acquire demand
afterward. Snapshot delivery is a neighboring user-code cut: its already
delivered batch remains valid, but cleanup there still ends that request's
authority to acquire work. Restart at the final public `cleaned-up` event
does not give the interrupted old operation ownership in the new sync run.
This extends enforcement; it changes no public law.

**Independent model and receiving inventory.** The publication owner adds
`subscription-lifecycle.ordered-read-retirement`. Its short array/lifetime
judgment crosses prefix and inclusive-cursor requests, predicate and snapshot
callback cuts, and control/unsubscribe/cleanup/cleanup-with-restart outcomes.
Sixteen fresh constructions vary two through five numeric rows and their
values. A real BTree index evaluates the stable nested predicate; it always
returns true and performs only its selected one-time action. The direct
recorder preserves every nonempty callback and undefined payload. Empty
readiness events retain their separate owner. After cleanup, a real source
insertion must reach the surviving direct subscription exactly once, as an
insert when nothing was delivered before cleanup, or an update with its exact
previous value when the callback already delivered that row. This distinguishes
clean retirement from leaked sent-key reservations and detached old demand.

**Pre-edit RED and neighbors.** On unchanged subscription source
`0785c765c9203aa4d0d1f490faba2af8289cd67d914a9ebf6651c6e6c61bf1c2`,
the complete receiving inventory reports 187 passed and 42 failed. The existing
limited-snapshot owner passes 81 and the actual live-query ordered-read owner
passes 47. Ten new retirement cells fail the native `returned` comparison in
fixed and random campaigns and shared fixed regressions. Unsubscribe during
indexed selection still receives the selected rows. Cleanup can receive an
insert whose payload is undefined, and still invokes the old result callback;
cleanup/restart can also acquire work in the new run. Snapshot-callback cleanup
likewise continues the interrupted acquisition. Calibration clean-run refusals
are not extra kill evidence. No setup failure, reach failure, timeout or
unhandled rejection supplies this RED.

The owner is
`b2d1840ddb59f5ea1a61404c2adc088e812dc726684817eff965a156b920e402`;
the neighboring live-query registration file is
`56e7efb644ab5423f0b417261b039a1fb118cd6e62e5b5bc5fc7932109f2a52f`.
Pre-edit evidence is
`/tmp/db-replay-ordered-read-retirement-r2-results-1201/`, with the complete
source archive at
`/tmp/db-replay-ordered-read-retirement-r2-red-source-1201.tar.gz`.
The earlier predicate-only discovery and exact failure traces are preserved
under the corresponding `r1-results` path.

**Repair and GREEN.** `requestLimitedSnapshot` captures its entry sync run.
After local selection, and again after snapshot delivery, it checks that run
and subscription before proceeding. These checks add no new lifecycle state
or recovery path. The existing upper live-query holder fence remains for its
owner to evaluate separately. On repaired subscription source
`32a6743acf451e0d22d4d966dd545a84684f6f1297fc3779f42deb626c42431d`,
the unchanged three receiving comparisons pass all 229 tests. Each of the
sixteen constructed states is reached five times in each fixed-seed and
unseeded campaign, excluding the additional 24 unrestricted histories in each.
GREEN, exact source/test hashes and measured reach are preserved in
`/tmp/db-replay-ordered-read-retirement-r3-results-1201/`.

The old 80/80 limited-method mutation proof remains intact but missed this
history dimension: its retirement occurred before a call or in later callbacks,
not during indexed evaluation, and it did not retire the sync run from snapshot
delivery. The guarded live-query receiver hid the lower direct-subscription
fault. A fresh complete ordinary/limited method census now includes the added
fences; its native kills, full receiving baseline and final scoped validation
remain required before claiming current-method closure. Core literal-true
adapters and the stated local callbacks bound this claim; it supplies no new
remote-provider or framework scheduling evidence.

Two authored wrong designs then test the comparison itself without changing
its expected answer. The clean control passes all 101 direct checks. Moving
the first fence after the sent-key reservation loop produces 14 native
`renewed` violations: the old operation publishes nothing, yet its poisoned
ledger suppresses the next run's `read-0` insertion. Four calibration clean-run
refusals are separate. Replacing only the second generation test with a
`cleaned-up` status check produces eight native `returned` violations: cleanup
and immediate restart leave the Collection ready, and the interrupted old
request acquires one loader/result instead of none. Two calibration refusals
are separate. There are no setup, reach, timeout or unhandled-error substitutes.
Their mutated source hashes are
`101608d705292a72e0672737d5506ebca2ecbb6aa3d3e3d16db1d173867ebec2`
and `ebc302703ecf77645712f62bef7ceb5424f78973f6fbd92efd719c1d0f413fd3`.
Source files, native failures and the clean control are preserved at
`/tmp/db-replay-ordered-read-authored-r1-results-1201/`.

A fresh independent source-only oracle review supports the two fence cuts,
the renewal insert/update distinction, and the existing parked-call control:
a call that begins while cleaned up must retain its detached wait, so a blanket
status-based rejection is wrong. The review supplies no additional executed
coverage or universal closure claim. Its prose correction distinguishes the
already-delivered callback batch from predicate retirement. A structural
TypeScript comparison confirms identical law, history grammar, model, driver,
comparison and calibration nodes from the RED owner through the census owner
and corrected prose, despite formatting and unrelated peer additions elsewhere
in the file. That capture is
`/tmp/db-replay-ordered-read-region-parity-1201/result.json`.

The complete seven-file receiving gate passes 5,989 tests, and scoped lint,
ESLint and the 409-file TypeScript check pass. Its first 195-site mutation run
is not closure evidence: an agent-set `ORACLE_GAPS_BAIL=1` caused Vitest to
abort later mutant copies in a batch. That run's 46 kills, three crashes and
149 reported gaps are retained losslessly under
`/tmp/db-replay-snapshot-current-r4-results-1201/`. No gap is waived or converted
to a kill by explanation. An exact physical M882 mutation at byte 60,803
changes the leading-cursor test from `!==` to `===`; Vite provenance confirms
the workspace source and the changed operator. The clean 81-test control is
GREEN and the physical edit gives 20 native `returned` violations. The native
one-site audit with default bail also kills it. A controlled two-mutant audit
of M863 and M882 kills both with default bail, but leaves M882 indeterminate
when global bail is one. Source, tests, seed and runner stay fixed. This
identifies an invalid audit setting, not a product-law allowance. Exact
provenance, raw outcomes and the paired setting comparison are preserved at
`/tmp/db-replay-snapshot-activation-r1-results-1201/`. The complete 195-site
audit is being repeated with default bail on the same immutable source and
test snapshot. Current-method closure remains pending that result.

Run the three comparisons from `packages/db`:

```sh
TANSTACK_DB_ORACLE_STATISTICS=1 pnpm exec vitest run tests/collection-subscription-lifecycle-publication-oracle.property.test.ts tests/collection-cleanup-restart-oracle.test.ts -t 'subscription-lifecycle\.(limited-snapshot|ordered-read-retirement)|collection-cleanup\.ordered-read-retirement' --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
```

## December 1: graph-turn progress and failure enforcement

**Law and authority.** The existing architecture supplies the law; this work
changes no public promise. "One relational graph" checks ordered loaders after
D2 drains and once on an empty-input turn. "Mutation boundaries and initial
readiness" supplies the Collection's literal-true initial synchronous cut and
requires graph-wide input progress before another ordered acquisition. Ordinary
label-only writes remain synchronous outside publication barriers. "Coherent
publication", cleanup, and normative law 16 govern publication, retirement, and
which failure may decide status. Error 212 retains its frozen diagnostic policy.

**Independent model and receiving cuts.** The new
`query/graph-turn-progress-oracle.test.ts` owns three judgments. A short ordering
checker judges actual builder/D2 drain and loader observations. A separate full
array computation judges public rows before/after preload, ordinary writes and
window moves. A lifetime projection distinguishes current graph failure,
retired graph failure, and an earlier eager first-load failure. Cleanup histories
reenter through a real projection, synchronous provider or publication callback,
optionally restart from `cleaned-up`, and check the successor's window and next
source write. A valid public call that throws is an operation observation;
construction and teardown failures are separate. The recorder unwinds a loop
only after recording an already-forbidden work prefix. A timeout supplies no
oracle verdict. Time spent inside a D2 drain, its private operator passes, and a
forwarding drain adapter stay outside the work bound.

**Reach and grammar controls.** Fixed seed 2326 and unseeded campaigns use the
same grammars and budgets: 18 progress, 12 failure, and 12 retirement histories.
The final normal run's constructed histories reach each of four progress states
10 times per campaign: empty input, source input, synchronous ordered refill,
and a settled keyed demand in a window turn. Each of nine failure cells
(current/retired/first-source failure by development/production/processless)
and six cleanup/restart cells is reached five times per campaign, before extra
random hits. Two independent progress builders per state preserve direct and
forwarding D2 paths. Every builder returns a fresh object, retains its original
state obligation in a WeakMap for generated outputs, and has a missing-state
calibration. Actual settled demand during an active window supplies the keyed
reach witness; provider settlement alone does not establish it. Empty turns,
queued input, joined-filter refills and keyed demand distinguish the relevant
control-flow alternatives. Primitive row values, both directions, zero rows,
one-to-five rows, and at-least-two-row refill/demand paths bound the grammar.
Pending provider promises are outside the initial synchronous-cut premise.

**RED before the production simplification.** The unchanged builder source
`007a92179f220f81cfae0e8527705defee221cd5e0275378d56b6edfb5255198`
passes the pre-trim 101-test owner. Deliberate skipped drains, repeated empty
loader checks, graph-failure suppression, stale failure attribution and
post-crash source input produce native `OracleViolation` results. The targeted
31-residual audit kills 18 before trimming; the remaining sites stay open until
removal or a later named-law kill. This is enforcement strengthening and a
behavior-preserving simplification; no failing baseline is claimed as a newly
found production defect. Earlier file-order timeouts never count as kills.

**Production simplification and GREEN.** A do/while drain removes the separate
`checkedLoaders` state and its inner pending-work branch. A finalized empty D2
drain executes no operator work. The current-run check retains the generation
fence while dropping duplicate configuration/state identity terms. Active sync
configuration already establishes the live Collection handle. `markReady()`
already establishes the initial ready snapshot, so the legacy empty transaction
is removed. The post-D2 generation fence and retry fence remain; retired loaders
and SyncMethods already fence the removed adjacent post-loader/post-publication
checks. The method shrinks from 4,124 to 3,578 source bytes; shipped bundle weight
is evaluated separately for the PR.

The ordinary scheduler double now records its `graph` event only when it
actually has operator work. Its expected work/publication trace is unchanged.
An explicit finalized-empty-drain check in `db-ivm/tests/d2-work.test.ts` confirms
zero operator invocations and output. These are fixture-fidelity controls, not
production-defect RED results. The same builder passes 2,109 scheduler, ordered
and deferred neighbors plus five real-D2 work checks. The final coherent latest
source snapshot passes 417 selected graph/admission/retry tests (including all
110 new-owner checks), scoped ESLint and the complete DB test TypeScript check.
The peer selection names only the four needed window-call constructions; it
makes no claim about an unrelated nested-QueryRef/union peer failure that the
cluster's other investigation owns.

**Complete current-method mutation proof.** Reviewed working-tree base:
`d3aec600e2ab62cc622a9dbeb0c4b3251e3a2a7f`. Exact builder source:
`b52de56dfb954d1a1ed1aec2d8f58083834c96d41a213aefadf40976b962e14d`.
Exact graph owner:
`a946eb5ed4088fb0f39901e3982316e22d72019c41579fb23014250ddab587e1`.
The fresh AST census covers all 57 current `maybeRunGraph` sites. All 57 have a
native named-law kill: 38 through the new graph owner and 19 through existing
admission/retry owners. Its 76 attempts contain 57 kills and 19 first-owner
survivals, with zero crashes, timeouts, setup failures or allowances. The runner
executes the graph instrument first for each mutation, then peer owners only
for a nonkill, so an uninstrumented preload cannot hide the comparison.

One final missing-`!retry` mutant is also rejected directly at
`public graph operation`: an otherwise legal unchanged-window call throws
`TypeError`. It shrinks to one eager source row. Direct replay with campaign
seed 2326, path `0:1:1:1`, property `graph-turn.synchronous-progress` and unit
`random seed: source input, direct D2` passes on healthy production and fails
at the same checkpoint on the exact mutant. Run the owner from `packages/db`:

```sh
pnpm exec vitest run tests/query/graph-turn-progress-oracle.test.ts --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
```

Lossless source keys, exact edits, source/mutant hashes, native verdicts and logs
are in `/tmp/db-graph-progress-v15-results-1201/`; replay is in
`/tmp/db-graph-progress-v16-results-1201/`. The evidence index is
`/tmp/db-graph-progress-evidence-index-1201.json`, with the coherent source hash
inventory at `/tmp/db-graph-progress-v14-source-hashes-1201.json`.

**Limits and rubric.** This is controlled core receiving evidence. It does not
establish arbitrary adapter promises, browser/framework scheduling, user-code
latency, D2-internal termination or universal correctness. The Collection's
initial synchronous cut is not transferred to Effect readiness. Existing
provider/framework owners keep their receiving responsibilities. ORC-001–010
and ORC-012–016 are supported by the authority, independent ordering/array and
lifetime judgments, legal bounds, actual cuts, calibrated comparisons, parity
and checked replay, canonical terms, shared cleanup, required reach and fixed
comparison above. No concrete remaining shared-fault hypothesis calls for an
additional ORC-011 formulation. The complete-method claim is bound to the
source and observation scope above, rather than a timeless mutation score.


## Caller-result signal presence, 2026-12-01

The existing subscription lifecycle history owner now observes that every
modeled caller supplies a signal and receives an acquisition result whose
request data still has a signal. Its shared caller-outcome judgment checks
that fact for active and detached demand; missing-signal calibrations corrupt
only the observation. They do not alter acquisition work or its outcome.
Existing laws, states, histories and campaign budgets remain.

This exposes an invariant local to `SubsetDemandController.startSegment`.
That caller always supplies `segment.abortController.signal`.
`requestSnapshot` reports the acquisition's request data: eager and detached
acquisitions retain the supplied signal, and on-demand acquisitions install a
composed signal. Every path therefore supplies the result callback's signal.
The callback must still inspect that actual acquisition signal, since replay
can cancel it independently of the logical segment.

The full lifecycle-history, temporal and source-health owners pass 2,217 tests
before and after changing only `options.signal?.aborted` to
`options.signal!.aborted`. The pre-edit controller SHA-256 is
`5b8f88c879b0087dd5b096ca691ee5a8bf88b8d1b7fcd67ac509a630a7384ac6`;
the post-edit source is
`3d9ed0e9d3f6b3e9afe2db4ff45e8002a88f70f9da85ccca88dee84f16525e8a`.
This removes a redundant optional-access branch under an enforced caller
invariant. It is not an equivalent-mutant allowance or an original-product
RED claim. Scoped lint passes. The proper package test typecheck at this
snapshot reports separate in-progress retention-owner diagnostics, with none
in the changed caller/temporal/source-health files. The complete current
controller census remains a separate obligation.


### Complete controller census after signal cleanup

The source-pinned census on controller
`3d9ed0e9d3f6b3e9afe2db4ff45e8002a88f70f9da85ccca88dee84f16525e8a`
completed all 216 changed-function mutation sites: 215 kills and one surviving
mutation, with no unowned site or observed baseline nondeterminism. It uses
seed 2326, two contexts, and one Vitest worker. The primary temporal, replay,
ordered-work and source-health owners run, together with the includes-work
correlation diagnostic receiver. This last selection does not claim that the
entire includes-work owner passed.

The remaining M104 changes `prior.state === 'failed' &&
equalKeySets(prior.keys, requestedKeys)` to OR in the refetch choice. It remains
an open request-control precision gap; the demand-retry work owns its repair.
The report supplies no allowance for that mutation. The signal cleanup itself
leaves no additional census gap. Results and exact stable keys are in
`db-replay-controller-signal-post-results-r1-1201/census/results.jsonl`; the
216-row normalized local record retains every verdict and the source hash.

## December 1: subscription receiving boundary and lease follow-through

This entry follows the source-reentry RED above. It preserves that RED and
records the later repair; the earlier pending verdict is historical.

**Law and authority.** Subscription publication follows the shared lifecycle
publication model: one newly visible key produces one insert, and a retired
subscription or sync run receives no later callback. The glossary separates
logical demand from acquisition leases; cleanup owns the retired adapter's
resources while established demand survives for restart. ARCHITECTURE law 13
requires a retired wait to release its listener, and law 9 ties request failures
to active demand. These are existing promises, not new notification-count rules.

**Receiving repair and RED/GREEN.** The twelve default/all-future ×
insert/newly-matching-update × nested-snapshot/unsubscribe/cleanup states use
`subscription-lifecycle.snapshot-source-reentry`'s shared model, driver and
occurrence-preserving comparison. The unchanged source
`6e5a0d01df24549a417031b5766579020b834ea49a2b8be9edec497097d31f7d`
failed both campaigns at `source publication`, as recorded above. The repair
makes `createChangeFilter` a pure predicate, captures the subscription's sync
run before predicate evaluation, checks retirement after it, then reserves keys
before invoking user callbacks. Insert deduplication also applies to full and
all-future subscribers; unseen update/delete semantics stay intact.

The first repair attempt filtered the final replay diff against private key
reservations. Its 29 neighboring failures (5,878 passes) rejected that design:
private inserts disappeared and retained deletes were lost. The corrected
`publishReplayRows` first restores key ownership from the public snapshot and
then sends its final diff through the same fenced event path. It removes the
old late reset, which could erase a reentrant callback's reservations. No new
reservation state was added. On immutable r20, all 5,907 tests across ten
subscription, ordered replay, refinement, source-health, truncate-readiness and
retention owners pass. The focused publication selection adds 158 passes.
Scoped ESLint and the package test TypeScript check also pass.

The r20 source pins are subscription
`036e9c99f087abea248046dac56568b08400e7ba9f27bba310c7472d44d6cd4f`,
change-events `3e6d01707d1377d3d299bd025eef171751503628186502e2bc570c2e57dfc2f7`,
state `20a17996b47c41404fd45a4dd4bfeca8ecb27d5c31dbad6499b0153e57e09ca5`
and sync `76abbf8e351fb6ec98276fa5e5753481868852aee125c56d41cfe1dbee538b17`.
The authored restoration of key tracking before predicate evaluation fails
again at `source publication`; it is a semantic restoration, not AST-key census
credit. r19/r20 reports are `db-replay-subscription-current-results-1201-r19/`
and `db-replay-subscription-current-results-1201-r20/` in the private evidence
store. The source-filter restoration plan is
`/tmp/db-replay-source-filter-exact-1201-r20.mjs`.

**Established demand across cleanup.** The expanded
`subscription-reentrancy.replay-lease` grammar exposed a loader that cleans up
during reacquisition and restarts. Marking established demand `starting` caused
cleanup to retire it as tentative admission. The pre-edit r14 failed seventeen
histories at `restarted`. Removing that assignment retains detached demand
until acquisition returns. The r15 baseline passes 125 tests; exact mutations
weakening the demand, attempt and sync-run ownership conjunctions fail at
`held` or `restarted` (32, 17 and 17 violations). The law keeps cleanup-owned
adapter resources separate from new-run acquisition leases.

**Collaborators and bounded retention.** The announcement grammar now holds a
sibling replay and supplies a throwing completion collaborator. It does not
promise notification multiplicity. Its r16 baseline passes 310 tests. Exact
mutations removing the announcement fence, error reporting, sibling hold,
sibling call or sibling continuation produce 62, 17, 17, 17 and 17 native
violations at `held`, `ownSettled` or `finished`.

`subscription-reentrancy.parked-admission` generates one through three waits
sharing a caller signal, then fulfills, rejects, releases or aborts them. Its
recorder observes native listener registration/removal, including once-removal;
the reference counts active waits and active acquisition leases. Five fresh
constructed builders per action enforce reach in each campaign. The r17
baseline and both staged simplifications pass 223 tests. Removing listener
release or the finish continuation each yields 47 violations at `settled/0`.
The simplifications remove an unreachable post-loader admission cleanup branch
and a redundant parked-wait `{ once: true }`; they grant no equivalent-mutant
allowance. Two initial-loader cleanup histories also run through the shared
lifecycle grammar, with cleanup owning retired resources.

`subscription-reentrancy.retired-failure-space` keeps one peer held while one
through four failed demands retire sequentially. A test-only diagnostic counts
the current replay's private failure entries: one while the failed demand is
active and zero after retirement. It claims no general heap bound or new public
API. The r18 baseline passes 25 tests; deleting `failures.delete(demand)` yields
17 native violations at `retired/0`. The fresh full reentrancy owner passes 506
tests and scoped ESLint. Exact source hashes, applied mutation IDs and mutant
hashes for r15–r18 are retained in
`/tmp/db-replay-subscription-handoff-normalized-1201.jsonl`.

**Retired admission and remaining controls.** The full-selection grammar adds
cleanup/restart inside an admission after a failed replay, then establishes a
full-state successor before that obsolete admission unwinds. Five randomized
builders enter this state in each campaign. r22 passes 965 selected tests
before and after removing the redundant identity check inside
`abandonTruncateReplay`. Weakening the outer completion identity fence then
fails at `retired admission`, because the obsolete admission overwrites its
successor's full-selection marker. Plans and source hashes are in
`/tmp/db-replay-subscription-handoff-results-1201-r22/`.

A separately tested attempt-loop deletion also passed that selection, but it
was not applied: one-demand histories do not establish its behavior when
reentrant reload replaces several peer acquisitions. That boundary remains
under investigation. Failure-notification multiplicity and delegated full-state
selection also remain authority questions. The new-scope constructor/filter/
event/ordered-key census is still running; no complete changed-function closure
or PR-readiness verdict follows from this entry. Predicate-fence evidence does
not cover cleanup inside change-message enrichment before subscription entry.
Provider/framework receiving responsibilities and arbitrary callback
composition remain outside these controlled core histories.


## Effect startup invariants and initial-gate receiving cuts, 2026-12-01

The source-only cleanup changes Effect source SHA-256
`06ab10a6a847eb068d3dad8877bd2569778b98e3e5a714c22ee7760d4c2b4f9e` to
`4287206f1cc41bf941cb3df9083932cb6ac4e924a721592c298330d282dbd926`.
It removes five pieces of redundant startup machinery:

- The constructor resolves a real FROM Collection before `start`; collecting
  that same FROM cannot leave a legal successfully constructed runner with no
  Collection source. The zero-source return is unreachable.
- Every read of `initialLoadComplete` is guarded by `skipInitial`, or follows
  `!skipInitial ||`. Assigning the flag only when `skipInitial` is false has
  no reader that can use it.
- Compilation supplies its required `sourceWhereClauses` Map before the
  constructor returns. Startup uses that Map directly.
- Cleanup start disposes the Effect before final `cleaned-up` publication.
  Disposal removes its status observer; even an already captured callback
  returns under `disposed`. The later cleanup-status fallback cannot be its
  active cleanup receiver.
- The initial `runGraph` already latches readiness and ends initial callback
  suppression. Its early return at this startup cut can only be a disposed
  runner. Repeating those steps after it adds no public result.

The unchanged production gates pass 3,689 tests over the source-health,
virtual-row Effect, disposal, cleanup-restart, deferred-acquisition,
ordered-repair-publication, ordered-work and replay-refinement owners, plus
161 actual React Effect callback receiving checks. With the new initial-gate
receiver included, post-cleanup passes 4,198 core checks and the same 161 React
checks. Scoped lint passes. The proper package test typecheck reports only an
index-suggestion test import of `WindowOptions` missing from the prepared
`db-ivm` declaration cache; it reports no changed runtime/gate diagnostic.
This is an invariant cleanup, not an original-product RED or mutation
allowance. It does not close the full changed-startup-function inventory.

The new `source-health.effect-initial-gate` receiver derives its prediction
from architecture laws 10, 16 and 17 and the Effect callback configuration.
Settled on-demand loads and eager Collection readiness establish the gate;
`skipInitial` does not change it. A failed source first load before it ends
the Effect. Later sync problems are health detail; a crash always ends it.
The public Effect call and actual adapter receipt observations distinguish
literal true, held and fulfilled results through ordered and unordered paths.
Five fresh constructions per cell, retained per-history obligations and
missing-reach controls enforce both campaign cuts.

Independent review rejected the first experiment's same-stack ordered
adapter-return expectation: the recorder saw adapter completion, while the
ordered chain still held its own participant. The documented synchronous
ordered cut explicitly names live-query Collections. The corrected receiver
checks ordered true results after a quiet host task and retains the unordered
same-stack cut. No production change answered that experimental RED, and no
broader negative Effect timing law is inferred from it.

The r7 receiver passes 677 target units on source `4287206f` and scoped lint.
Of eleven exact startup mutations, nine produce native law violations,
covering removed initial-load tracking, wrong stopped-source classification,
missing or non-Error source-error delivery and missing health delivery.
The status-handler readiness latch and status-listener release mutations
survive that receiver. They remain open: a further transient ready-callback
health/update history and a separate cleanup ownership receiver are being
added. These later local extensions are not credited by the r7 result.
The full source-health r6 run also exposed a separate direct-subscriber
replay regression under the newly combined subscription/filter source. Its
four failures remain with that repair; the gate target's GREEN does not make
that broader owner GREEN. No allowance or full runtime closure is claimed.

### Effect source diagnostics

The Effect callback contract and frozen error catalog (codes 134 and 135)
determine the error class and message. The source-health receiver counted
callbacks, and the static site checker inspected source templates.
`production-errors.effect-source-diagnostic` compares the value that the
public callback receives after startup settles. Five generated histories per
campaign reach each of eight states. They cross development and production
with pending cleanup, failed first load, crash, and a ready control.

On unchanged Effect source
`96f1e8ea39c996283c14b0325e9c6cd194b9963311be193247b6b02fc0c12e2c`,
the native report `edcba9fad643` passes all 37 clean units. At the
`source diagnostic` checkpoint, production pending-cleanup histories kill
M151 and M152, which remove the Error 134 message and its Collection ID.
Development failed-first-load histories kill M177, which delivers
`undefined` in place of the documented Error. Scoped TypeScript and lint
pass. The receiver uses one controlled eager source and observes its
diagnostic callback in Node.

### Predicate membership and repeated-key receiving evidence

The completed r21 four-owner inventory judges 200 new-scope sites on the r20
source: 147 native kills, 40 survivors, eleven unreached sites, one crash and
one setup error. It uses the default native-verdict mode, not ordinary-assertion
kill mode. Every one of the 45 `getOrderedKeys` sites is killed. The 53 open
sites are constructor (ten), replay publication (two), event delivery (eleven),
key filtering (fifteen) and predicate filtering (fifteen). Its source-pinned
ledger is `/tmp/db-replay-subscription-new-scopes-r21-final.jsonl`; no nonkill
receives kill credit. This inventory exposed missing source-membership
histories, not permission to waive the sites.

The primary publication owner now supplies
`subscription-lifecycle.source-filter-membership`. Its independent model
projects source membership and prior selection into event kinds, values and
previous values. Matching updates, predicate entry/exit, excluded updates,
inserts and deletes cross tracked, explicit-selection, all-future and full-state
modes. Three additional histories exercise insert–update,
insert–delete–insert and update–delete–insert through actual publication
deferral. That production boundary concatenates queued commits, so a repeated
key in one callback batch is legal. The model follows each key's source rows
and selected membership; it does not import the production filter or its
classifications. The recorder preserves every occurrence, sorts only between
keys and checks that held deferral publishes no row callbacks.

Each of the 44 declared states has five fresh randomized builders. With the
pinned framework's five bases per builder, the normal r25c fixed and random
campaigns each reach all 44 states between 25 and 28 times (1,116 histories per
campaign including sixteen generated histories). Missing-state calibrations
bind every builder. Payloads vary from -100 through 100, row count from one
through three, and each key has one through three legal commits. The grammar
rejects an update of an absent key and does not generate an absent-to-absent
transition. Removing a selection mode loses its unseen-update/delete
consequence; removing a membership edge loses the corresponding enter, stay or
exit judgment. Removing repeated-key histories loses the same-batch reservation
and deletion-release boundary. No optimistic, callback-reentrant, framework or
real-provider claim follows.

The replay-lease owner also adds a reload from the old acquisition's unload,
with two through four retained demands. Its reference keeps cleanup-owned old
resources separate from each new-run lease. The r25c combined membership and
control baseline passes 1,870 tests, and the same selection passes after the
attempt-loop break is removed. The helper already checks current ownership
before starting physical work; the caller's additional post-call break is
removed. Weakening the remaining outer completion identity fence still gives a
native `retired admission` violation. Baseline source is `2e4913dc…`, staged
simplified source `6dcf120e…`, and the exact mutant is `136a8ef6…`. Correcting the
handoff comment yields shared source
`02666951cdd00c8f815eb9e8bf1b03d61f6752552c2cb4877aecfda0062fdac6`.
The complete artifact pins are in
`/tmp/db-replay-subscription-membership-pins-1201-r25.json`; native logs and
exact source edits are in
`/tmp/db-replay-subscription-handoff-results-1201-r25c/`.

The preceding one-demand r22 loop-removal experiment remains historical; r25c
supplies the added peer/reload evidence before the shared deletion. Earlier
r23 archive-metadata and r25/r25b partial-clone failures were setup failures,
not product RED results. The r26 compiler-alias failure also ran no comparison.
The r26b source-pinned census follows all 53 historical nonkill keys through
the new membership owner and keeps nonkills open. It remains pending. Scoped
ESLint is green; the package test typecheck reports three separate in-progress
owner diagnostics and none in the subscription/membership files. The final
coherent full-owner run, final-source mutation closure and sender-side receipt
boundary remain separate obligations.


Typecheck attribution correction: `packages/db/tsconfig.json` maps
`@tanstack/db-ivm` to its source, so the preceding `WindowOptions` diagnostic
was not a declaration-cache defect. The in-progress index-suggestion oracle
imported that type from the wrong module. Its current import correctly names
`query/compiler/index.ts`. That correction is separate from the runtime
changes; the historical failed invocation still supplies no typecheck GREEN.

### Source publication retirement and pre-application row-copy cleanup, December 1

The sender and the transaction application boundary are separate owners of the
cleanup law. Cleanup invalidates the interrupted sync run synchronously, even
when a final `cleaned-up` listener immediately starts a ready successor. Neither
message enrichment nor an earlier subscriber may authorize further delivery
from the retired batch. A partial-update getter can run earlier: copying that
new row precedes installing its write. Cleanup at that cut abandons the removed
batch, and its applied receipt must reject with `AbortError`. Retirement after
application preserves the existing literal-`true` receipt contract. Authorities
are `SyncAppliedReceipt`, ARCHITECTURE's cleanup and coherent-publication
sections, and the existing applied-retirement controls in the retention owner.
These are enforcement repairs under those laws.

`subscription-lifecycle.snapshot-source-reentry` now records source rows, an
explicit boolean index and row metadata immediately before its authored action.
The partial-update root getter sees the prior rows/index/metadata. The insertion
enrichment getter and earlier subscriber see the applied rows/index/metadata.
Those measurements establish the receiving probe's premise; the oracle does
not promise that every equivalent implementation evaluates getters at the
same time. Raw `true` versus Promise carriers, applied versus aborted settlement,
and source rows/active index metadata after cleanup are compared separately
from target callback occurrences. An externally retained index instance may
keep its old snapshot after cleanup; the source's active registry, rather than
that retired instance, supplies the cleanup observation.

Evidence obtained before the relevant production edits:

- The 48-path sender grammar rejected unchanged `publishEvents` at
  `source publication`: 227 checks passed and 66 failed. Its changes-manager
  source SHA was `2824f649107b52a3b24a911b3d3c62baabd5b38f00da083ba51432a8d96551c0`.
- Capturing sync-run identity before enrichment and fencing each recipient
  reduced the failures to the partial-update root-getter cleanup paths.
- Before editing state application, the strengthened source-application
  comparison rejected source SHA
  `20a17996b47c41404fd45a4dd4bfeca8ecb27d5c31dbad6499b0153e57e09ca5`:
  275 checks passed and 18 failed. The shrunk trace saw the old row and index
  before cleanup, then a resurrected row and literal `true` after cleanup.
  The oracle SHA for that RED was
  `98476f1b5fdcc4e256a1cca2bf376f49439207470e91193e5b3c2a7d4d9d63ea`.

The state repair computes a partial update's merged value before storing it and
checks whether its sync run survived that computation. It shares the existing
truncate abandonment path: reset commit bookkeeping, mark each removed
transaction invalid, reject its applied receipt, and let the outer drain process
a successor's queue. It adds no recovery lifecycle. The sender captures the run
before user getters can execute and checks it before each captured callback,
while retaining callback failure aggregation.

The repaired sources are state
`77e70150ebec705c0cd09033cdef03bca6ead187933db0d2da487e170daa43e2`,
sync `76abbf8e351fb6ec98276fa5e5753481868852aee125c56d41cfe1dbee538b17`,
and changes
`5b4de0715943e8d541bd77405638d5e1c087bfa9bf68b77c94fb0c422a5f1012`.
The source-reentry comparison passed all 293 registered checks. The unchanged
cleanup and retention owners passed 1,696 checks, including true-after-applied
retirement, empty-restart optimistic rollback and abandoned-before-write controls.
Both source-reentry campaigns reached all 48 declared receiving paths, with
fresh randomized constructed histories and bound missing-state calibrations.

Seven native wrong designs failed the intended comparisons without timeouts:
unfenced recipients, status-only recipient fencing, capturing identity after
enrichment, deleting the pre-store fence, status-only pre-store fencing,
fulfilling an abandoned transaction, and omitting its invalidation error.
The first three fail `source publication`; the remaining four fail
`source application`. The independent source observations distinguish these
from subscription replay settlement: a target subscription's publication hold
is not the source transaction's application receipt.

The first complete `publishEvents` method census found 16 kills and seven gaps
among 23 sites, at seed 2326. Its missing distinctions were empty commits,
layout-only receiving callbacks and publication-listener failure propagation.
The added `subscription-lifecycle.source-sender-channels` owner supplies those
receiving paths with the same production method. Its reference predicts channel
occurrences from empty, layout, data, and combined data/layout transactions.
It preserves callback multiplicity and the first executed failure's exact
identity without imposing an order between the layout and change channels.
The layout driver uses per-row authored order metadata: a replacement instance
moves while the old instance keeps its prior position. No production change was
needed to close these seven enforcement gaps.

The final sender owner SHA is
`40c0cc46a0ac6bec851a7c597414b0588bc3b15b906b0cb2707938b439078bce`.
Its two properties pass all 340 selected checks. The complete sender method
recensus kills all 23 current sites, with no nondeterministic baseline units
(run `df649abd1777`, source SHA above, seed 2326). It preserves all 23 kills
from preliminary run `a1fdbd3fb585` after adopting per-row order metadata and
removing the unsupported interchannel-order constraint. The 290-site state /
203-site sync method censuses remain pending in this record until their exact
final-owner results are collected. No allowance applies. The retention owner
remains SHA `870096c6ebcb1f4c02c5f22269945c7d2898edfaec1f43d67a16955b8602c926`;
its fixed-input layout parity and preserved budgets are documented above.

Limits: these histories judge controlled core source/receiver boundaries,
including the real internal layout-observer channel. They make no new network,
framework-host or compiled-include claim. Source reentry uses one to three
matching keys and partial updates; channel histories use two through four keys,
finite numeric payloads and full-row updates. The source callback stages and
pre-application copy cut are measured receiving premises, not a universal
getter-scheduling API. Current-method closure is not claimed for the pending
state/sync censuses.

### Ordinary old-row getters during truncate prefix enrichment, December 1

The truncate owner now reaches another legal cleanup cut: an ordinary stored
row getter executes while core copies the old delete prefix. The production
driver first applies an equal full-row update with a fresh raw row containing
only `id` and an enumerable, stable `value` getter. The getter remains disarmed
through that update, then calls public cleanup when the later truncate reads
it. It returns the same authored value. This witness uses no virtual-field
replacement, proxy, or private cache mutation. The earlier exploratory virtual
field probe supplies no product evidence.

The authority remains the cleanup-start and accepted-sync-transaction laws.
Cleanup invalidates the old run synchronously. An old prefix that has not been
announced cannot subsequently clear the surviving direct subscriber's replica
or re-establish a replay barrier. A retained run still announces its truncate
once. The shared model now observes that public announcement for this receiver;
its row and receipt rules remain unchanged.

Before the added production fence, the bounded native slice passed seven
checks and failed two, one in each campaign, at `returned`. Cleanup rejected
the receipt with `AbortError`, but the retired run still delivered an old delete
batch. Retain and terminal-restart controls distinguished ordinary replacement
from retired publication. The actual receiving stack enters
`enrichWithVirtualPropsSnapshot` from `commitNextPendingTransactionBatch` while
the public sync `commit()` is executing.
That RED pins state `77e70150…` and truncate owner `65bb428c…`. Its captured
fixed-campaign coordinates are seed `2326`, path `0:2:2:2`, property
`truncate-readiness.cleanup-reentry`, and unit
`random seed: old row getter/cleanup/immediate/replacement rows/ready row/0`.
The random campaign independently shrank to the same history with seed
`-691352785` and that path. The final owner's direct replay is tracked
separately; a captured command alone is not a checked replay.

The repair checks the captured sync-run generation after prefix enrichment,
before clearing source state or announcing truncate. It uses the same
abandonment path as the existing callback and partial-copy fences. State SHA
`58c0b95ccf2ace0210e741938cfe59d4607314f2d1b032247dfdbdab3d62394e`
and truncate-owner SHA
`e26f5646389a23b6cdcde56b9a2a2cefc00a0dd301bb91444dd37786810d75bb`
passed 4,041 checks across the truncate (1,866), retention (434), and publication
(1,741) owners. The truncate grammar preserves seed 2326 and its existing
20-run budgets. Its 90 declared shapes each have five fresh randomized
builders in both campaigns. Four fixed regressions use the same model,
production driver, and comparison as those generated histories.

Five direct production mutants were rejected at their intended comparisons:
removing the prefix fence or replacing it with a status check failed
`returned`; skipping receipt rejection failed `returned receipt` and
`settled receipt`; keeping the application flag failed `optimistic settled`;
and stopping the outer drain failed `returned`. None of these controls timed
out. Fixed regressions supply the direct control executions; the complete
generated GREEN run establishes the declared reach. Earlier exploratory
mutant runs that hung during shrinking are not counted as kills.

The complete sender census above executed publication-owner SHA `40c0cc46…`.
A later limits-prose correction changed that file to `0fce1114…` without changing
executable bytes; byte parity is recorded in the saved evidence. The 4,041-check
run uses the later shared publication owner `a76241ab…`, subscription source
`0785c765…`, and the state/sync/changes pins stated here and above. Full current
state/sync mutation closure and retention migration kill preservation remain
pending; this receiving repair does not waive either obligation.

An independent oracle-review pass on those exact truncate/state pins found no
material blocker. It verified the ordinary raw-row premise, the disarm-before-
observation rule, the source-row/event/metadata application measurement,
announcement counts, and the absence of a cleanup barrier wait that could hide
retired work. That review was source inspection; the executed RED/GREEN and
control evidence remains the runs above. It makes no claim for arbitrary
throwing cleanup or an external provider.

The later receiving-inventory audit found a required gate omitted before the
earlier state production edits. The retained native IndexedDB cross-tab witness
materially calls both drain functions through public Collection startup,
native receiver application and accepted local writes. Its real-browser
coherent-publication and receipt observations therefore belong in the receiving
inventory. The converted Node owner uses controlled channels and
`fake-indexeddb`; it does not supply those host premises. The Playwright witness
still needs a compatible `oracleProperty` registration that retains the real
browser/provider, histories, budgets, shared model and original observation
cuts. Merely importing that API into the Playwright spec would not convert it.

The core RED/GREEN evidence above remains evidence for its stated core paths.
It does not satisfy that missing pre-edit native gate. Later native results
must be identified as later evidence, not relabeled as pre-edit results. No
allowance or native-boundary closure is recorded. Further state production
adoption is held until the compatible native owner and the core owners pass on
the preserved pre-edit state `58c0b95c…`; the existing Playwright witness stays.

### Prospective native IndexedDB receiving gate

The native Vitest configuration starts the existing Vite browser fixture.
Chromium, Firefox and WebKit open independent same-origin pages and run the
actual IndexedDB and BroadcastChannel APIs. The Playwright registrations
remain in place and use the same authored comparisons. The existing
`test:indexed-db:browser` CI command runs both lanes.

The source-pinned native suite passed 140 units on
`58c0b95ccf2ace0210e741938cfe59d4607314f2d1b032247dfdbdab3d62394e`,
with scoped TypeScript and lint passing. The generated owner executed 10
fixed-seed and 10 fresh histories on each engine. Its fixed seed remains
`1179`. The compatible fixed histories retain overlap with held local intent
and page-close evidence, confirmation and rollback, 21 startup/peer/local
publication placements and 90 admitted retirement histories. The Playwright
inventory retains all 165 registrations, including the original
Chromium-only DevTools premise. The retained suite passes 153 tests with its
12 existing Firefox and WebKit DevTools skips. The native test guide records
the distinction between these Collection application laws and the remaining
protocol-specific Playwright cases.

The clean overlap passed in all three engines. In a private source-pinned
checkout, exact site M727 removes the held optimistic insert from the
replacement event batch. HTTP response capture proves that each browser
loaded that mutated state module. All three reject the observed
`native replacement callback snapshot 0`. The separate native split control
rejects the partial replacement at `native replacement publication 0`
after the original page closes, through the same retained-publication checker.

Exact M809 removes event emission from an applied native commit. The first
preserved failure is `chromium: native generated 0 terminal publication`
under the public-rows law. Its receipt replay and direct replay of seed
`-791301908`, path `1:2:1:1`, reconstruct the same history, reach the same
three browser-page premises, and reject the original engine, law, and
checkpoint. These are source-served browser controls. This native gate
judges the modules fetched by the actual browser. The Vitest runner's
in-memory mutation transforms cover its Node context.

The final replay gate also rejects M809 through the named constructed unit.
Seed `1663730225`, path `0:1:0:0:1:1:1`, reconstructs the authored examples and
reproduces the same engine, law, checkpoint and native-page premises. With
the source restored, that path executes one actual browser history and
passes. The healed seed `1179`, path `0:2:0:2:3`, likewise executes exactly
one browser history even though fast-check visits 23 predicate candidates.
The receipt records those counts separately.

The refreshed manifest and campaign tests pass all 128 checks. The checked
repository replay command selects the native Vitest owner and records one
successful replay witness for each previously healed generated and constructed
path. The campaign receipt confirms one actual browser-history execution on
each path.

This establishes the later, prospective native gate for the stated state
source. The earlier receiving-inventory omission remains recorded above.

A separate scratch candidate removes the manual `processed` result protocol.
During a drain, a Set records pending-queue array identities. Reentrant
admission requests the current array; intrinsic Set traversal visits each
request. Application detaches its pending array before applying rows or
publishing, so later admissions request the new array. The batch returns only
its optional publication failure. One guard requires a committed transaction
and either no persisting optimistic transaction or a truncate. A committed
transaction with no operations still applies; a queue with only open
transactions does not. An optimistic transaction
still holds ordinary sync work, while a truncate still applies. The
abandonment helper rejects its receipts, then its callers return explicitly.
No application or comparator cut moves, and the Set exists only for the drain.

An independent source review found no counterexample in the inspected ordinary
admission, cancellation, held/open transaction, failure or cleanup paths. The
candidate SHA `6fc1588774cfb7aef2cc973938e93de6f883d0d34824af07b5703d1ec074f45e`
passed 5,135 checks across 13 files and scoped lint on the root710 snapshot.
Those files include the prior ten core owners, the SortedMap oracle and its
supplemental examples, and the sync-reentrancy supplemental cases. Both
minified Vite builds passed. With only this candidate and its corresponding
private-name mapping changed, the production exports bundle fell by 19 gzip
and 80 brotli bytes; the typical app fell by 16 gzip and 30 brotli bytes. Both
lost 42 uncompressed minified bytes. This incremental comparison uses the same
production bundling and compression as the repository size tool; it does not
replace the final merge-base size comparison.

This candidate is not adopted. Its full changed-function mutation census and
the required native receiving gate remain pending. A proposed worker watchdog
was rejected during independent review: the synchronous commit contract gives
no wall-clock deadline, so worker silence remains a timeout rather than a law
kill. No watchdog, new progress law or comparator-side-effect promise was
introduced to classify the old infinite-drain mutations.

### December 1 completed-demand retry precision

The accepted distinction is operation control: retrying failed exact demand A
revalidates A; changing demand to different completed B does not turn A's
failure into explicit revalidation of B. This is not a general minimum-I/O
promise. Authority is `LoadSubsetOptions.refetch`, ARCHITECTURE's Demand
grouping and ownership and applied-settlement rules, and the Query collection
guide's retained exact-cache acquisition and `staleTime` contracts.

`includes-temporal.completed-demand-retry` extends the temporal primary owner
through the shared `includes-demand-retry-oracle.ts` definition.
`replay.query-completed-demand-retry` receives the same model and comparison
through an actual QueryClient and Query collection. A peer retains completed B;
the Query receiver uses infinite staleTime without invalidation or direct
writes. The controlled core adapter retains exact successful and rejected
results. Neither expected backend calls nor rows use production's segments,
refetch flag, cache key, or acquisition classifier. Observations are backend
calls, applied source rows, the controller-ready promise outcome, and its
per-key outcome callbacks; those callbacks are not public health-tree counts.

Five constructions per state keep random first keys, widths two through four,
and a positive gap. Every construction uses the framework's five bases, beside
the twelve-history generated unit. The actual after-gate reach totals are:

| State | Core fixed / random | Query fixed / random |
| --- | ---: | ---: |
| Cached disjoint B after A fails | 28 / 27 | 28 / 30 |
| Cached overlapping B after A fails | 29 / 30 | 29 / 28 |
| Retry failed exact A | 30 / 30 | 30 / 29 |

The unchanged controller source is
`3d9ed0e9d3f6b3e9afe2db4ff45e8002a88f70f9da85ccca88dee84f16525e8a`.
Both receiving baselines pass 66 tests. Exact AST mutation M104 changes the
retired-demand test from `failed && exact` to OR. Both receivers reject it at
`held`: backend calls become B, A, B instead of B, A, and B's controller-ready
promise stays pending behind the unnecessary backend read. Each receiver has
eleven reproducible fixed-seed failures. Eleven random and eleven calibration
failures are retained separately and supply no additional kill credit.

The adjacent M103 removes the refetch argument. Each receiver rejects it with
six fixed-seed failures because the own-demand retry reuses A's rejected exact
result instead of making its new backend read. The full temporal owner passes
1,279 tests and the full Query publication receiver passes 372 after the
options refactor. Scoped core/Query typechecks and changed-file lint pass.
The r2 and r6 direct-source proof records independently verify literal edit
positions and whole mutated-file hashes. The r6 reach record preserves the
printed campaign counters. Seed 2326 is the fixed campaign seed.

The prior full controller census's 215 native keys plus this new M104 proof
cover its 216 source-pinned keys. Final coherent-head oracle validation remains
separate. This evidence does not cover cache eviction, arbitrary freshness
policies, general transport optimality, or arbitrary cancellation schedules.
No allowance or TanStack/oracles defect is claimed.


## Effect startup resource ownership, 2026-12-01

The cleanup/restart oracle now registers
`collection-cleanup.effect-startup-retirement` through
`effect-startup-retirement-oracle.ts`. This extends enforcement of the accepted
cleanup and space laws; it changes no public law. Collection cleanup ends an
Effect's ownership even when a synchronous adapter callback interrupts that
Effect's startup. A disposed Effect must retain no source subscription or live
source callback, and must start no later source acquisition.

The previous late-Effect histories started cleanup before construction. They
therefore missed disposal inside an initial ordered load or static include
demand. Counting returned unsubscribe handles alone also could not prove a live
leak: a producer can clear its event emitter during cleanup. The new receiving
path keeps a real direct subscription across cleanup, restarts the source,
and records actual delivery to the retired Effect's source callbacks. Separate
unwrapped observers prove readiness, health, invalidation, truncate, and cleanup
emissions. Earlier and later sources receive their own real probes too.

The model permits different active observer counts and imposes no Effect
same-stack readiness requirement. Constructor subscription claims are checked
before any repeated disposal can hide a construction defect. The driver then
checks disposal while adapter cleanup may remain held, settled cleanup,
post-restart retired callback silence, and exact authored row delivery to a
healthy peer Effect, a fresh Effect, and the surviving direct subscription.
Peer updates are checked before the driver intentionally cleans that peer up.
Reach uses the acquisition count captured at constructor return, never later
probe or fresh-Effect loads, and requires the actual cleanup boundary for
retirement histories. It does not require any particular observer registration
API to be used.

### Evidence for the isolated repair candidate

The reviewed oracle definition has SHA-256
`1784d55568347712db961b92b84f86b13138554775b305e8c2bf49de702f65d8`.
The unchanged Effect source is
`754130f57c0375bfe719bad0454afc88b72727e7147a29dfe6fc7d9c326a294b`.
The isolated repair candidate is
`96f1e8ea39c996283c14b0325e9c6cd194b9963311be193247b6b02fc0c12e2c`.
It returns immediately when the runner became disposed after each static
`setDemand(plan, plan.initialKeys)` call and after `loader.start()`. No extra
observer state or recovery lifecycle is added.

- **Law:** public `Collection.cleanup({ dependents: true })`, `Effect.dispose`,
  the glossary's cleanup-start boundary, and architecture laws 13, 14 and 16.
- **Reach:** five startup profiles (direct subscription, direct ordered,
  joined demand, middle ordered, and static includes), each crossed with
  healthy disposal, cascade cleanup, and internal cleanup. All 15 constructed
  states reach five histories in each normal campaign, with fixed seed 2326
  and a random seed. Both use the 24-history generated run budget. Per-history
  WeakMap obligations and each state's missing-reach calibration enforce the
  constructed outputs too. The two fixed empty-acquisition regressions supply
  no generated reach credit.
- **RED:** from `packages/db`,
  `pnpm exec vitest run tests/collection-cleanup-restart-oracle.test.ts -t collection-cleanup.effect-startup-retirement --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false`
  on unchanged production has 22 failed, 48 passed and 190 skipped units. The
  direct/middle ordered and static include retirement histories fail at
  `live retired observers` through actual source event delivery. Healthy
  controls and the existing direct/joined early-retirement paths pass. Failed
  clean-run prerequisites in calibrations are not credited as separate mutant
  kills.
- **GREEN:** the full cleanup/restart owner passes all 260 units on the isolated
  two-fence candidate. Scoped ESLint and the scoped cleanup/startup test typecheck
  pass. A wider frozen package typecheck still reports separate aggregate-select,
  includes-outer-join work, and source-health fixture diagnostics; it supplies no
  package-wide typecheck GREEN.
- **Mutant:** all five exact source mutations produce native `OracleViolation`
  failures. Making either new fence unconditional fails `constructor claims`;
  disabling either fails `live retired observers`. Deleting
  `this.unsubscribeCallbacks.add(statusUnsubscribe)` also fails
  `live retired observers`, closing the historical surviving exact status-release
  key. No timeout, raw runtime failure, or setup failure is counted.
- **Replay:** random campaign seed `-1463154987`, shrink path `0:2:2:2:2`, unit
  `random seed: static includes: internal startup retirement` fails on the
  unchanged source at `live retired observers` and passes on the candidate.
- **Limits:** controlled synchronous source acquisition, bounded primitive rows,
  static inline includes, and the explicit Collection/Effect resource boundary.
  This receiver does not claim real-provider shutdown, arbitrary asynchronous
  Effect handler settlement, exact active observer counts, or the Collection's
  initial synchronous readiness cut for Effects. Full changed-start-function
  mutation closure and integration of the isolated candidate remain the runtime
  audit's obligations; this subsection does not claim their completion.

The complete logs, exact source edits, pins, and native results are in
`/tmp/db-effect-startup-v9-results-1201/`. The v1 incomplete partial clone and v6
incorrect mutation-coordinate selector are setup failures, not product RED or
mutant evidence. V9 repeats RED, GREEN, direct replay and all five exact kills
with the final oracle. Prior v5/v7/v8 results are development evidence only.

### Oracle rubric review

An independent `oracle-review` source review found no remaining blocker for the
synchronous startup-retirement comparison after its requested repairs. It found
that repeated disposal could hide constructor ownership and that target-only
probes could miss peer listeners. Both were repaired before the final run. Its
follow-up suggestions also removed the registration-dependent reach condition
and replaced callback-count liveness with exact authored row observations.

| Requirements | Result |
| --- | --- |
| ORC-001–003 | Existing cleanup/space authority, a terminal ownership model independent of startup control flow, and adjacent executable contract/driver/check prose. |
| ORC-004 | The reported ordered trace and adjacent static-demand trace reconstruct through the grammar. Profile, retirement, held cleanup, initial writes, skipInitial, host, rows and width vary startup boundaries and reentry; cleanup before a source exists is outside this legal grammar. |
| ORC-005 | Real Effect startup, source cleanup/restart, direct subscription, and positive event producers reach the named constructor/disposal/restart cuts. Exact peer/direct rows prove the corresponding receivers remain usable. |
| ORC-006 | Wrong-delivery calibration and five native source-mutant kills, including both original defect sites and the historical status-release gap. |
| ORC-007 | Fixed/random campaigns use the same model, driver, check and 24-run budget. The saved seed/path/unit replay was executed RED and GREEN. |
| ORC-008–009 | A terminal ownership obligation needs no replica of the production lifecycle. Named source claim counts account for the direct subscriber and the healthy peer separately from the retiring Effect. |
| ORC-010 | `withHistoryCleanup` runs every cleanup and retains primary/secondary failures. The driver records public operation errors rather than substituting them for expected ownership. |
| ORC-011 | No concrete shared semantic classifier fault requires a second reference formulation: the model states a terminal resource obligation and imports no production lifecycle computation. |
| ORC-012–014 | This source-pinned record bounds the claim. Healthy/retired neighbors and exact mutants distinguish its boundary; no real-provider or cross-framework handoff is claimed. |
| ORC-015 | All 15 constructed states have five fixed and five random hits, with original per-history obligations and missing-state controls; fixed regressions do not supply reach. |
| ORC-016 | One `oracleProperty` registration, two fixed histories through its shared model/driver/check, and shared calibrations. No ordinary unit test is registered in the definition module. |


Startup v9 changed-file oracle lint also finishes GREEN on the verified branch
base `d3aec600e2ab62cc622a9dbeb0c4b3251e3a2a7f`. It reports the expected pinned
plugin installed outside the isolated checkout and no rule or run-budget
finding. This is additional static evidence for the source-pinned candidate,
not a replacement for the runtime audit's full-start closure.

## December 1: reload preserves an unfinished private replacement

**Law and repair location.** Reload keeps the source Collection's current rows
as the new run's baseline (glossary, Reload). It does not restore rows from a
subscriber's older public snapshot. Atomic replay keeps that public snapshot
while current demand loads; fulfillment publishes the kept source rows plus
new-run writes. Current failure keeps the previous public snapshot and reports
its own error. Obsolete transport settlement decides neither. This is the
existing source/replay contract, not a change to Effect or ordered-query policy.

The actual Effect receiving history `ordered-work.superseded-source-replay`
first exposed the mismatch. Its direct source subscription retained an older
row after a held truncate emptied the raw source and a reload retired that
replay. Collection receivers use a delegated publication control and passed.
The repair belongs to the direct subscription's private baseline handoff.

**Primary RED before production.** The replay owner adds
`subscription-replay.reload-during-replacement`. Its reference uses an initial
public row and a separate Map of authored source rows that reload keeps. It
computes a Map diff without reading production replay state. The grammar
crosses empty/equal/changed/other-key source baselines, an optional other-key
patch per new run, obsolete fulfillment/rejection, current fulfillment/rejection
and one through three consecutive reloads. The old and current transports stay
held independently; later runs can share a provider transport while owning
separate acquisitions. The recorder compares exact callback batches, public
subscriber rows, source rows, pending-completion presence and current error
identity at held, obsolete-settled and current-settled cuts. A failed completion
can still hold publication closed; absence of a pending promise is not readiness.

Unchanged subscription
`d982fe914132dd0fe206421623f0dd376699923b75e5e457bf80432ab24eb0e2`
fails 543 checks at the native `current settled` comparison, with 1,384 passes.
The smallest trace has an empty kept source baseline and no new-run write: the
subscriber retains `{ id: 'one', value: 0 }` instead of delivering its delete.
Changed and other-key baselines also expose discarded private updates/inserts.
Every current-failure control passes. The pre-edit fixed/random campaigns and
fixed regression are preserved in
`/tmp/db-replay-subscription-handoff-results-1201-r30b/`. Earlier one-reload and
success-only expansions remain in r29/r30; they are not substituted for the final
grammar. The command, from packages/db, is:

```sh
pnpm exec vitest run tests/collection-subscription-replay-oracle.property.test.ts -t subscription-replay.reload-during-replacement --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
```

**Repair and GREEN.** `retireSyncRun` captures an existing private replacement
before cleanup discards the retired replay control. `handleTruncate` accepts that
baseline and copies it through the existing lazy factory. Ordinary reloads keep
the published-row default; delegated consumers still allocate no private buffer.
No queue, generation or replacement state was added. The real `failReplacement`
caller is a delegated graph subscription, so its empty-Map factory never runs;
a direct helper-only call was not invented as a receiving premise.

On repaired subscription
`0785c765c9203aa4d0d1f490faba2af8289cd67d914a9ebf6651c6e6c61bf1c2`,
all 1,927 primary tests pass. Each of the 96 declared states has five fresh
builders with missing-state controls. The fixed and random campaigns each run
2,416 generated/constructed histories and reach every state between 25 and 27
times. Payloads remain generated from -100 through 100. The fixed regression
uses the same model, driver and check; it supplies no expected answer.

**Mutant.** Restoring the public-snapshot baseline by omitting the captured
private baseline argument fails again at `current settled` (exit 1, no signal
or timeout). The source hash is
`7578b9821c99b0b92888c4c26631a0d3c94b4af3cf864ed8ee83bdb937b524aa`.
This authored original-design restoration supplies defect sensitivity, not
unearned AST-key census credit. Its exact source edit and pins are in
`/tmp/db-replay-subscription-r31b-original-design.plan.json`.
The full immutable task snapshot pins are in
`/tmp/db-replay-subscription-reload-pins-1201-r31.json`.

**Neighbors and remaining work.** The coherent snapshot also pins state
`77e70150…`, changes `5b4de071…` and publication owner `40c0cc46…`. The primary
GREEN and authored RED completed in r31b. Its aggregate eleven-owner command
then reached a 180-second launcher limit after three complete native passes:
source health (1,662), load-subset replay refinement (729), and publication
(1,577). It reported no OracleViolation. The eight unfinished owners run
separately in r32 with the same source snapshot and an adequate bound; the
three completed owners are not rerun without cause. The publication owner's
later `0fce1114…` hash changes one limits string only; independent byte comparison
confirms all executable source is identical.

Actual Effect/Collection receiving validation, complete changed-function
mutation closure and the final coherent package checks remain required. The
core property does not establish provider completeness, arbitrary ordering,
optimistic overlays, framework timing or cleanup/restart equivalence. No
allowance or PR-readiness verdict follows from its GREEN result.


The later shared-file check confirms Effect source
`96f1e8ea39c996283c14b0325e9c6cd194b9963311be193247b6b02fc0c12e2c`, exactly
the v9-tested repair. This supersedes the earlier integration-pending status;
no production reapplication was needed. The separate full-start mutation
inventory and final combined-source validation still belong to the runtime
audit. The new resource owner's source and comparison remain unchanged.

### Completion of the coherent neighboring run

The r32 continuation passes all eight unfinished owners: replay 2,592,
lifecycle history 228, lifecycle 128, ordered-window calls 77, reentrancy 526,
index suggestion 2,507, retention 434 and truncate readiness 1,262. Together
with the three complete r31b owners, the same immutable source snapshot passes
11,722 native tests across eleven owners. No signal, timeout or OracleViolation
occurs in r32. Reports are
`/tmp/db-replay-subscription-handoff-results-1201-r32/`.

The new 281-site r33 census covers constructor, sync-run retirement, truncate
setup, physical reacquisition, attempt completion, failure control, replay
publication, event delivery, key filtering and predicate filtering. Its seven
applicable oracle files pass the ordinary baseline. Instrumented baseline and
mutation verdict collection remain running; no inference from the behavioral
GREEN closes a surviving or unreached mutation. The user's decision on the
meaning of the existing `emitEvents` boolean remains separate; no new boolean
expectation or callback-count law was added.

## Unordered initial-root settlement receiving evidence, 2026-12-01

`source-health.initial-root-settlement` extends the existing source-health
owner at the unordered root path. ARCHITECTURE laws 10 and 16 already require
its exact initial load to settle before readiness. An applied partial result
and an independently ready source Collection cannot fulfill that obligation.
The independent model filters immutable authored rows and predicts held and
settled cuts. The driver records public preload settlement and every
`status:ready` snapshot, so later error handling cannot erase an early ready
publication. Filtered and unfiltered roots exercise the matching subscriber.

The source-pinned R1 experiment uses subscriber SHA-256
`67345ac7e2a327300fd137ce8231b292568074803e7d29ca5f775dd61492a4cf`,
definition SHA-256
`7a45374d7622f5e9121869844cef28e57c4a34bf369dd07becf5a36ba1f44c16`,
and primary-runner SHA-256
`e55a05f045e4cadd59b82937b2daa7ef3f30629c1a29a0c214641c7552a674b2`
over local HEAD `d3aec600e2ab62cc622a9dbeb0c4b3251e3a2a7f`.
From `packages/db`, the target command is:

```sh
node ../../node_modules/vitest/vitest.mjs run tests/source-health-oracle.test.ts --testNamePattern 'source-health\.initial-root-settlement' --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false
```

Unchanged production passes 693 units. Scoped ESLint and the full DB package's
`tsconfig.test.json` check pass. Each campaign reaches all 32 declared cells:
filter present/absent, source ready/loading, zero through three applied rows,
and load success/rejection. Five fresh builders per cell retain their generated
reach obligations through a WeakMap; missing-reach controls reject omissions.
Measured constructed reach is **25 histories per cell in each campaign**
(800 per campaign). The fixed seed is 2326; the random seed is -2042182935.
Each campaign also runs 40 unrestricted generated histories; those alone have
zero hits in some cells and supply no minimum-reach claim.

Replacing the rejection-priority bridge with direct raw-result tracking gives
subscriber SHA-256
`ae41a28d289135501da0a6a39d89c53a3d245e9cb7d2e775b74d915f3b226b76`.
The comparison reports **162 native violations at `settled`**. For example, an
empty source whose held load rejects instead fulfills preload, reports ready,
and announces an empty ready snapshot. The run totals 274 failed units and
419 passes: the other 112 failures are bound calibrations whose clean runs
already violate the law. Those 112 supply no additional mutation kills.
Raw artifacts are retained in `db-replay-initial-root-results-r1-1201/native`;
the local parsed reach receipt is `db-replay-initial-root-reach-summary-1201.json`.

This is enforcement of existing laws. The grammar and two receiving paths
supply ORC-001–005; corruption controls and the native mutant supply ORC-006;
the two seeds supply ORC-007. The model introduces no state machine (ORC-008)
and preserves the source/query readiness distinction (ORC-009). Copied ready
snapshots and passive host observation preserve the receiving cut; cleanup
stays outside it, with no cleanup-fault claim (ORC-010). No shared semantic
fault requiring a second formulation was identified (ORC-011). This pinned
record supplies ORC-012; empty/nonempty, mixed-filter and success/rejection
neighbors supply ORC-013. The claim stays at the controlled Node boundary
(ORC-014). Constructed reach and its controls supply ORC-015; the primary
runner registers through `oracleProperty` only (ORC-016). Rows retained after
an initial error, Promise subclasses, arbitrary host schedules and external
framework/provider behavior remain outside this receiver.

### Subscriber tracking simplification source review

Subscriber SHA-256
`029f0ee6db98107c8c5ed2a2375567b5978131a9a3a9d9c0caaa22d68d300af8`
differs from the R1 subscriber only by deleting the post-subscribe loading
bootstrap and changing `await Promise.resolve()` to `await undefined`.
Reconstructing those two removed spellings reproduces the exact R1 source hash.

A new subscription starts ready. Its option status listener is installed
before any initial snapshot; ordered acquisition starts after that installation.
Every ordinary, deferred, and replay loading transition uses the same status
setter. The option listener precedes user status reentry, installs its loading
entry before tracking can call out, and removes it before resolving readiness.
Revision fencing stops stale delivery after nested or ABA transitions. The
post-subscribe bootstrap therefore supplies no missing transition for an active
subscription. Unsubscription ends that ownership even when its status label
still reads loading; it creates no new tracking obligation.

Both await spellings resume with undefined through the native Await mechanism,
then throw the same captured error. The cleanup keeps the existing `.catch`
observation of an adapter Promise and adds no second observation of that
Promise, including a subclass. Static ESLint configuration has no
`await-thenable` restriction. This source argument and R1 instrument calibration
do not replace the post-edit receiving checks or final mutation reconciliation.

R1 also has a checked guarded replay through `node --import tsx
tests/oracle-replay.ts`, selecting this property, seed 2326, path
`0:1:1:1:1`, and unit `random seed: unordered root configured without filter,
source loading, 0 applied rows, reject/0`. The unchanged baseline records one
execution, 50 runs, and `failed: false`; the raw-tracking mutant records one
execution, one run, `failed: true`, and the native `settled` violation. The
first log classifier overlooked ANSI escapes. The normalized raw logs and
execution witnesses establish the replay result; that classifier's assertion
supplies no kill. Its source-pinned receipt is
`db-replay-initial-root-guarded-replay-proof-1201.json`.

On the post-cleanup subscriber `029f0ee6…`, subsequent receiving checks pass
3,574 core units, 161 React units, 869 Effect-gate units and the 693-unit
initial-root target, with scoped lint clear. The later full typecheck reports
a separate new alias-receiver `SyncAppliedReceipt` issue; R1's earlier DB test
typecheck remains its clean source-pinned result. Final integrated types and
mutation closure remain required.

### Ordered callback input and loader-lifetime source review

Subscriber SHA-256
`e71dc7b885537b1e30c2fc499f1dde4e486b4cd0c46f0c8b1b8abbbefdaec844`
changes two spellings from `029f0ee6…`: the ordered callback accepts its actual
Array input directly, and its loader call uses the established loader after
the retained holder guard. Ordinary change delivery and both snapshot paths
construct Arrays; `CollectionSubscription` exposes an Array callback contract.
No production caller supplies the callback an arbitrary Iterable.

The ordered registration requests no initial snapshot. It enters the source's
change-subscription set only at the end of `subscribeChanges()`, which then
returns before holder assignment. No authored call occurs between holder
assignment and loader assignment: cleanup registration updates a Set, event
registration installs listeners, and the loader constructor reads compiled
metadata. `loader.start()` runs after assignment. Cleanup during active sync
entry waits for its returned teardown, so it supplies no intermediate callback
at that construction boundary. Teardown clears the holder before disposing or
clearing the loader. Once the holder guard passes, processing the actual Array
introduces no authored call before the loader receiver is obtained. Reentry
inside the loader occurs after that lookup and is unaffected by optional-call
syntax.

The holder guard remains. An ordered local index read can invoke an authored
predicate getter that starts public query cleanup, then return to its pending
snapshot publication. The new cleanup receiving probe is prepared to test that
specific path through real index operations; no native rejection or measured
reach is claimed for it yet. The earlier `029f0ee6…` checks are pre-edit evidence
for this smaller callback change. Its post-edit GREEN and current-source
mutation results remain pending in this entry.

### Root replay loading-progress receiving evidence (2026-12-01)

The existing source-health owner adds `source-health.root-replay-progress`.
`Collection.isLoadingSubset` documents pending load-more work. A root demand's
current replay acquisition is that query's work even while publication keeps
its last complete rows. This is an observation gap under the existing public
contract; the oracle adds no loading-event timing policy.

R14 pins subscriber SHA-256
`e71dc7b885537b1e30c2fc499f1dde4e486b4cd0c46f0c8b1b8abbbefdaec844`
and companion oracle SHA-256
`717423084ae386ff5b456b8817525588f954675a2b682697d80dfb18fae07ac6`.
The target command, from `packages/db`, is
`node ../../node_modules/vitest/vitest.mjs run tests/source-health-oracle.test.ts --testNamePattern 'source-health\.root-replay-progress' --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false`.
Its unchanged-production baseline passes **357 units**. Fixed seed `2326`
and random seed `-667159777` each reach all 16 states: matching/ordered root,
truncate/reload, zero/one source row, and first replay success/rejection. Each
state has exactly 25 constructed histories, with 40 additional unrestricted
histories per campaign. The second replay always succeeds and independently
requires fresh held-work progress. The parsed receipt is
`db-replay-root-progress-reach-summary-1201.json`.

| Exact mutation | Native comparison rejection | Additional failed units |
| --- | --- | --- |
| Classify every root status event as lazy | 162 at `first replay held` | 112 calibration clean-run failures |
| Ignore the `loadingSubset` status branch | 162 at `first replay held` | 112 calibration clean-run failures |
| Omit the progress bridge creation | 162 at `first replay held` | 112 calibration clean-run failures |
| Retain the resolved bridge in its map | 162 at `second replay held` | 112 calibration clean-run failures |

Each mutation exits 1 with 274 failed and 83 passing units. Only its 162 native
`OracleViolation` reports earn kill credit. A bound calibration first requires
its selected clean run to pass; its 112 failures are recorded separately. The
source-pinned raw baseline, four mutation logs and `result.json` are in the
R14 `root-progress` artifact directory. R13 captured the snapshot before the
new property ID entered the registry. Its unknown-property registration error
ran no target history or mutant and supplies no runtime result.

ORC-001/002/003: the public progress API supplies authority; a small independent
pending/settled model and nearby prose explain the five public cuts. The model
does not read subscription maps, tokens, status classifiers, or loader state.
ORC-004/005/013: both public replay entry points, empty/nonempty sources and
first success/failure have constructed reach; the second cycle distinguishes
stale resolved bookkeeping. Current held native acquisitions and actual sync
run changes establish receiving reach, while emitted progress is checked
against synchronous public reads. Cleanup and abandoned demand are outside
this two-current-replay grammar. ORC-006/015/016: four native wrong designs,
fresh builders, generated-output obligations, missing-state calibrations and
the shared comparison enforce the property without ordinary example tests.
ORC-008/009: the model's only progress distinction is pending versus settled
current work; the next replay distinguishes completed bookkeeping from live
work. Terms retain their glossary meanings. ORC-010: the driver releases held
requests and its query/source, and restores passive host observation before
cleanup. These four mutation runs report their original public held-cut
violations. ORC-011 identifies no concrete semantic fault shared with another
reference computation. ORC-014 makes no cross-provider or framework claim.
This entry supplies ORC-012's source-pinned account. ORC-007's two campaigns
are verified; its guarded seed/path replay is prepared and remains unrun here.

The prepared guarded replay uses seed `2326`, path `0:0:0`, and unit
`random seed: matching root truncate, 0 source rows, success then success/0`.
It strips ANSI escapes before classifying native failures. No final lint,
typecheck, guarded replay, or complete changed-function mutation verdict is
claimed by R14's target result. Other source-health owners continue to judge
rows, request errors and readiness. These controlled native-Promise evidence
bounds authorize no gap allowance.

### Root progress ready-transition invariant

Subscriber SHA-256
`0b71277ce0aa3076baea8b439c76882fce8127ab984f50fe5089227e41416e2d`
removes the ready-handler's redundant `if (deferred)` from `e71dc7b8…`.
It reads the established bridge, deletes it, and resolves it. This removes a
dead alternative; it does not waive historical M49 or introduce a new law.

`CollectionSubscription` starts ready and changes status only through
`setStatus`. A ready transition therefore follows `loadingSubset`. The
subscriber's internal status listener is installed before any snapshot and
before adapter code can register another listener. For a nonlazy root, that
listener installs the bridge in its map before tracking can emit a query event
and invoke authored code. The ready handler deletes the bridge before
resolving its native Promise. Duplicate ready labels emit nothing; an ABA
transition installs its own bridge, and the status revision fences stale
outer delivery.

The only other removal is subscription teardown. A nonlazy root has no keyed
demand-controller plans: both compiler plan-registration paths first add their
source ID to `lazySources`. Its controller clear therefore invokes no adapter
or abort callback between removal and the immediate `finally` unsubscribe.
Unsubscription sets its one-shot flag and advances the status revision before
releasing acquisitions. It suppresses both captured and later status delivery.
The builder clears lazy-source classification only after all subscription
teardowns. Cleanup during active sync setup waits for the returned teardown;
it supplies no earlier removal that can leave this ready handler active.
Promise subclasses returned by adapters do not change the native bridge's
resolver or make it invoke handlers synchronously.

This argument covers the current status producers, both bridge-removal sites,
reentry and partial setup. It does not infer the invariant from the 16-cell
progress matrix alone. The R14 progress result belongs to the preceding source
pin. The `0b71277c…` receiving, mutation, replay, lint and type results remain
pending in this entry.

### Ordered snapshot cleanup receiving evidence (2026-12-01)

`collection-cleanup.ordered-read-retirement` extends the existing cleanup owner
through `collection-cleanup-ordered-read-oracle.ts`. ARCHITECTURE law 14 and
Atomic window publication require query cleanup to retire graph delivery and
abort an interrupted window operation. The model independently keeps an
unaffected direct source subscriber alive for a later write. A nested
value-stable predicate getter starts public query cleanup during an indexed
local snapshot. No fixture calls a subscription callback manually.

The first receiver was too broad. R14's dropped-holder mutation survived:
the getter could run during the ordered loader's earlier boundary/count read,
before the subscription's snapshot callback was pending. That survival earns
no kill or allowance. The repaired premise requires nested passive wrappers
around both the actual index read and
`CollectionSubscription.requestLimitedSnapshot`. Each delegates the original
receiver, arguments and result unchanged. The getter starts cleanup only while
both method scopes are active, excluding the earlier loader reads.

R15 pins subscriber SHA-256
`e71dc7b885537b1e30c2fc499f1dde4e486b4cd0c46f0c8b1b8abbbefdaec844`,
definition SHA-256
`acb43e71e7bc1eec5a14c067dbed3e2d2608cfc2663e2424a59f1cf989bf24ab`,
and registering runner SHA-256
`56e7efb644ab5423f0b417261b039a1fb118cd6e62e5b5bc5fc7932109f2a52f`.
From `packages/db`, the command is
`node ../../node_modules/vitest/vitest.mjs run tests/collection-cleanup-restart-oracle.test.ts --testNamePattern 'collection-cleanup\.ordered-read-retirement' --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false`.
Unchanged production passes **47 units**. Fixed seed `2326` and random seed
`992672144` each reach both widening states in exactly 25 constructed histories
per state. Their additional 20 unrestricted histories reach widths 2/3 in 8/12
and 9/11 histories respectively. Five fresh builders per state preserve their
reach obligations on generated outputs through a WeakMap. Ten missing-reach
and two wrong-window-error controls use the same comparison.

Deleting only the ordered callback's `if (!subscription) return` produces
mutant SHA-256
`fc581b3ea56e16327d9d0fd4a48305ba1e8aa84dc479d3085ba977ad54f7f8fc`.
It exits 1 with **22 native `retirement` violations** across both campaigns.
The public window receipt rejects with `TypeError` instead of the model's
`AbortError`; cleanup fulfills, the query is cleaned up, and no publication or
host rejection excuses that wrong receipt. Its 12 calibration clean-run
failures are separate from kill credit. The mutation run's random seed is
`-889100376`. A representative fixed-seed failure shrinks to width 2, base 1,
empty tag, path `0:0:0`. R15's raw logs and `result.json`, plus the parsed
`db-replay-ordered-read-reach-summary-1201.json`, preserve these distinctions.

The retained holder guard therefore has a lawful public receiving witness.
This result does not require restoring the removed Iterable fallback or the
optional loader lookup: change delivery supplies Arrays, and active holder
ownership establishes the loader's lifetime, as reviewed above.

ORC-001/002/003: accepted cleanup and window laws determine the compact
independent result; nearby prose explains the real receiving scopes and public
cuts. ORC-004/005/013: widening from one row to two or three, generated row
identifiers/tags, actual getter preservation and exact snapshot-read reentry
reconstruct the distinguishing legal history. Cleanup outside that read is a
different schedule. ORC-006/015/016: the native dropped-guard mutation,
fresh constructed histories, generated-output obligations and bound controls
establish sensitivity and enforced reach without ordinary unit tests.
ORC-008/009: the model keeps only initial membership, cleanup settlement,
window outcome, peer rows and publications; it copies no loader bookkeeping.
ORC-010: wrappers and passive host observation are restored, held fixture
resources are cleaned up, and the public receipt retains the observed error
name for the shared comparison. ORC-011 identifies no concrete shared-model
fault requiring another formulation. ORC-014 makes no remote-provider or
framework claim. This entry provides ORC-012's source-pinned review.
ORC-007's fixed/random campaigns ran; guarded seed/path replay remains a
separate pending check.

R15's scoped lint reported closure-flow narrowing of the receiver's two
boolean flags. A mutable flag holder repairs that test-only typing problem
without changing the schedule, law, observation or production. Its new
definition SHA-256 is
`b211ac4dc4527c238946c9cb069388c5cd8c3d83cbe50dd94a3d2ba33865048a`;
post-repair lint, types and repeat native execution are pending here. The
existing widths and 20-run budget remain unchanged. This controlled eager
source witness does not establish remote acquisition, replay, asynchronous
adapter cleanup, restart, or arbitrary accessor policy, and grants no gap
allowance.

### Root retry from the public health listener (2026-12-01)

The existing source-health owner adds
`source-health.root-health-listener-retry`, defined in
`source-health-root-retry-oracle.ts`. ARCHITECTURE law 16 requires a successful
root load started after a failure to clear that request error. Law 17 supplies
the public notification from which an application can queue its retry. The
older overlap grammar waits for failure handling to drain before retrying;
it cannot challenge a failure continuation that runs after a new load starts.
The new schedule queues public `setWindow()` from `health:change` using the
host's actual `queueMicrotask`, without prescribing a reaction count.

The independent model uses only failure-before-new-start and held/successful
settlement. At initial-query readiness, health is clear. The failed later
request is announced on the query's own node. While its newer retry is held,
the request error stays; after the retry's rows apply and its native adapter
Promise fulfills, health clears and the public window receipt fulfills.
Source health and the already-ready query status stay healthy/ready throughout.
The model contains no production request counter, watermark or classifier.

R16 pins subscriber SHA-256
`0b71277ce0aa3076baea8b439c76882fce8127ab984f50fe5089227e41416e2d`,
definition SHA-256
`eeaa89211cc46c9ab5e6617f684d94ef5028ea19772b0dcce1f4a23a3c49f9d1`,
and registering runner SHA-256
`c1aa3a177abe514d8cda106c5988e773eee7c560ec007c8e4788ba75bbd32619`.
The command, from `packages/db`, is
`node ../../node_modules/vitest/vitest.mjs run tests/source-health-oracle.test.ts --testNamePattern 'source-health\.root-health-listener-retry' --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false`.
The unchanged-production baseline passes **71 units**. Fixed seed `2326`
and random seed `-1140431703` each reach all three width states in exactly
25 constructed histories per state. Their additional 30 unrestricted histories
reach widths 1/2/3 in 11/12/7 and 12/12/6 histories respectively. Actual reach
requires adapter rejection, the matching public health notice, the listener's
queued retry acquiring new held work, and the older acquisition's signal
already aborted before that new work settles. Five fresh builders per width
carry their generated-output obligations through a WeakMap. Fifteen
missing-state controls and six wrong-health controls use the shared check.

The exact M29 mutation forces only
`if (decides()) this.rootLoadsBeforeFailure = this.rootLoadsStarted` to take
its assignment unconditionally. Its SHA-256 is
`25c08046eea20dab25350a5fa6085d233adea4d095bad4d58946f0c10040d4a1`.
It exits 1 with **32 native `retry fulfilled` violations**. The fulfilled
retry leaves the older request error, with its exact injected cause, on the
query's node instead of clearing it. The receipt still fulfills, status remains
ready, source health remains clear, and no host rejection supplies the kill.
The other 21 failing units are calibration clean-run failures and earn no kill
credit. Eighteen units still pass. The mutation run's random seed is
`1898462606`. A representative fixed-seed failure shrinks to width 1, base 1,
empty tag/message, path `0:0:0:0`.

R16's first helper incorrectly classified these native failures because
Vitest's JSON `failureMessages` retained the outer fast-check error without
its nested cause. The default text reporter preserved each native
`OracleViolation` under its failed test header. The repaired helper strips
ANSI, matches those exact native causes to the failed JSON test names, and
keeps calibration failures separate. Reclassifying the saved raw artifacts
matches all 32 native failures, all 21 calibration failures, and no other
failure. This is an experiment-classifier repair, not an oracle-framework
allowance. R16's raw baseline/mutation logs and JSON plus
`db-replay-root-health-retry-reach-summary-1201.json` retain the evidence;
the original helper's failed exit prevented subsequent gates from running.

ORC-001/002/003: laws 16/17 supply authority, the independent temporal model
predicts four public cuts, and nearby prose names the production boundary.
ORC-004/005/013: varying widths, source row IDs/tags and failure messages keep
the legal queued-retry schedule generated; the older overlap property checks
the adjacent already-in-flight case. A retry before the failure, and adapter
success before its rows apply, are excluded. Actual acquisition and abort
evidence enforce the claimed receiving premise. ORC-006/015/016: the exact
M29 mutation, bound controls, fresh builders and generated-output obligations
demonstrate native comparison sensitivity and enforced reach without unit
tests in an oracle. ORC-008/009: held versus successful retry matters to the
next public health observation; no internal continuation order enters the
model. ORC-010: failed calls retain their captured public outcomes, passive
host observation ends before fixture teardown, held requests are resolved,
and query/source cleanup releases resources. ORC-011 names no additional
shared-semantic fault needing a second formulation. ORC-014 makes no external
provider or framework timing claim. This entry supplies ORC-012's pinned
review. ORC-007's fixed/random campaigns pass; guarded replay is prepared with
seed `2326`, path `0:0:0:0`, and unit
`random seed: health-listener retry holds new root acquisition at width 1/0`.

After R16's snapshot was taken, the three callback-mutated listener booleans
moved into a mutable holder to prevent TypeScript closure-flow lint narrowing.
That typing-only receiver edit changes its definition SHA-256 to
`da8e7b3be591ba88884951bab8a5d747c7b17288721a1f56a93ce62870572daa`.
Its law, model, generated grammar, observations and 30-run budget are unchanged.
Native rerun, guarded replay, scoped lint and integrated types remain pending
for that newer definition here. This evidence establishes the guard's need
under the accepted law; it proposes no product-law change and grants no gap
allowance.


### Subscription next-use and optional-handler native follow-through (2026-12-01)

This append-only entry records a test-gap repair on the subscription source
`0785c765c9203aa4d0d1f490faba2af8289cd67d914a9ebf6651c6e6c61bf1c2`
and change-event source
`a59268d2fe0667c34b824539a3bbf2a65054bc653a228dbef89022af02c6b471`.
It changes no production code. The complete owner snapshot is
`/tmp/db-replay-subscription-expanded-pins-1201-r35b.json`.

- `packages/db/tests/collection-subscription-lifecycle-publication-oracle.property.test.ts`: `a76241ab3a02c905c9231c90ff39df6ceee3b616148558d2222fd38a24fec715`.
- `packages/db/tests/collection-subscription-reentrancy-oracle.test.ts`: `fe673753894ab0545e46dde2bd9d8da5f9aa257938580e5379ccd46c28653165`.
- `packages/db/tests/collection-subscription-replay-oracle.property.test.ts`: `cb09d65f9d7aa42f52d855c8812ebc3317d8e8e4491e30b96c879576f3c37f4c`.

The governing laws and their independent judgments remain separate:

- Source membership and prior selection determine event kinds and update
  previous values. `subscribeChanges` initial-state semantics and the existing
  strict-consumer/per-key causal contract supply the authority. The publication
  owner's Map projection now reaches a deferred insert/delete followed by a
  later published reinsert. Without the constructor's callback-side key deletion,
  the first deferred batch leaves stale selection and suppresses the next insert.
  The previous grammar ended before that next use.
- Only queued setup or active acquisition work holds subscription loading.
  The shared lifecycle grammar and public subscription status supply the
  authority. A surviving subscription with no demand now crosses one through
  three cleanup/restart cycles. Public status is read inside each new adapter
  entry before and after `markReady`, then after microtask settlement. The
  previous restart grammar always carried demand and could not distinguish
  unconditional loading from work-dependent loading.
- The scoped subset-error callback is optional. Ordinary acquisition settlement
  preserves the caller and original Error, restores subscription readiness,
  and delivers a matching event when that callback exists. Omitting it creates
  no uncaught callback error. `SubscribeChangesOptions.onLoadSubsetError`,
  `SubscriptionLoadSubsetErrorEvent`, and the shared acquisition/settlement
  contract supply the authority. Literal true and fulfillment are controls for
  asynchronous rejection and synchronous throw. The comparison checks handler
  presence, not notification multiplicity.

The optional-handler recorder initially missed an undefined listener's
microtask TypeError: all 165 comparisons passed while the runner reported an
uncaught exception. That diagnostic is not a kill. The repaired recorder uses
`captureMicrotaskErrors` from the existing test support. Its wrapper executes
callbacks in their original microtask turn and records thrown values for the
same primary comparison; cleanup restores the wrapper. The model independently
expects no uncaught callback error because this grammar's supplied callback
does not throw. Three registration mutants then fail the intended
`acquisition settled` comparison rather than merely ending the runner red.

Evidence on the r35b snapshot:

| Primary property | GREEN tests | Declared reach in fixed/random campaigns | Native wrong design |
| --- | ---: | --- | --- |
| `subscription-lifecycle.source-filter-membership` | 1,045 | All 52 states 25–26 / 25–27; 1,316 histories per campaign | Constructor key-deletion omission: 62 failures at `source membership` |
| `subscription-replay.restarted-work-readiness` | 45 | New no-demand state 27 / 28; all six states reached | Unconditional detached-work announcement: 17 failures at `idle restart` |
| `subscription-reentrancy.acquisition-error-option` | 165 | All eight states 25–29 / 25–28; 212 histories per campaign | Three registration mutations: 32 failures each at `acquisition settled` |

The normal commands select these properties in their existing primary owners
with `vitest run --coverage.enabled=false --typecheck.enabled=false
--maxWorkers=1 -t <property>`, under `packages/db`. Their fixed campaign stays
at seed `20261201`; the reseeded random campaign used `2326`. Membership and
readiness retain their 16-run budgets; the new optional-handler property has a
12-run budget. Five fresh randomized builders enter each new state, with the
same missing-reach controls and generated-history checks as the primary owner.

All 26 surviving historical membership mutation keys are killed again by
positive, individually selected native units. The former 27th key was the second
copy of the predicate condition in the removed duplicate insert/delete branch;
it is recorded separately, not counted as a kill. Source changes already
consolidated that branch before this test extension. Native field deletion
removes its adjacent comma as well as the property so the semantic AST mutation
is valid TypeScript. An earlier invalid double-comma attempt is retained as a
setup-only diagnostic. No timeout, setup failure, or uncaught runner error
receives native-kill credit.

Artifacts:

- `/tmp/db-replay-subscription-handoff-results-1201-r35b/` contains baseline
  logs, native plans/results, and setup-only diagnostics.
- `/tmp/db-replay-subscription-expanded-reach-1201-r35b.json` retains each
  declared state's campaign counts.
- `/tmp/db-replay-subscription-expanded-normalized-1201-r35b.jsonl` contains
  31 current stable-key native kills: the 26 retained keys and five new keys.

These are bounded controlled-core observations. Membership permits arbitrary
cross-key ordering but preserves per-key occurrences and causal order; it
ignores virtual properties. Optional-handler histories have no source rows,
replay, callback throw, or provider timing. No-demand restarts judge subscription
status independently of query readiness. None supplies a framework or external
provider handoff. The later actual Effect/window superseded-replay evidence is
owned by the ordered-work receiving entry and uses the replay repair's shared
authored restoration.

Raw insert/delete `previousValue` remains an unresolved contract/gap question.
The apparent documentation authority at `docs/guides/live-queries.md`, Delta
Events, applies to Effect `enter`/`exit`/`update` events. It does not define raw
Collection `insert`/`delete`/`update` metadata. The public raw ChangeMessage type
has an optional field for every kind. This extension therefore does not invent
an absence/presence rule for transformed raw inserts or grant an allowance.
The `emitEvents` Boolean meaning and delegated failed-replay tracking guard also
retain their separately pending maintainer decisions.

The r33 instrumented census was intentionally stopped after preserving its
partial report and two passing 9,220-test unmutated baselines. It is incomplete;
its setup-error record for an undefined listener is not a kill. Its exact
281-site manifest now drives native census r36 in the same single owned worker
slot. This is the eleven-function tranche named by r33, not the complete changed
Subscription file; the other snapshot and replay methods retain their separate
ledgers. That census checks current source anchors and uses earlier killing-unit
names only after a complete positive baseline confirms those units execute.
Complete changed-function closure remains pending; this entry supplies no gap
allowance or overall readiness verdict. Scoped ESLint for the three expanded
owners passed after the observation repair.

### Root progress receiving-premise correction (2026-12-01)

An independent cross-review found that the root-progress receiver proved only
the first cycle's authored settlement. Its states say `success then success`
or `reject then success`, but its original reach gate did not inspect the
second held acquisition's outcome. An aborted or rejected second acquisition
could finish public loading progress and satisfy the original observations.
The progress law correctly allows any settlement to end loading; that does
not prove the separately claimed successful receiving path.

The R14 results above retain their observed comparisons and native held-cut
violations. Their printed reach counts do not independently establish the
second cycle's success. This is an oracle receiving-premise gap, not an
allowance or a product-law change.

The driver now counts a cycle only when its nonempty current held-acquisition
set has actually settled with the authored outcome. Reach requires both held
cycles and both authored settlements. The law, model, histories, two-cycle
grammar, run budget and comparison remain unchanged. The definition changes
from SHA-256
`717423084ae386ff5b456b8817525588f954675a2b682697d80dfb18fae07ac6`
to
`01e4170e09f965b704ec640c14dcf465f2dd02f33ff3dc3d123f57dbcb1219f1`.
Fresh baseline, measured reach, four native mutations, guarded replay, lint
and types remain pending for this stricter driver. The existing missing-reach
controls continue to use its shared comparison.

Two independent cross-reviews then challenged the bounded new receivers. The
root-progress review accepted the public loading-progress authority, temporal
model, event/read recorder and existing native held-cut failures. It found the
second-cycle premise gap above and confirmed that the two-settlement reach
gate repairs that source-level omission. Its stricter-driver execution remains
pending here; source review does not replace that run.

The separate review of root-health-listener retry and ordered-read retirement
found no additional supported authority, model-independence or receiving-reach
blocker within their declared bounds. It independently checked the 32 native
retry-settlement and 22 native retirement failures against their raw reports,
including the distinct calibration clean-run failures. The exact indexed
snapshot scope, preserved authored getter, public queued retry and applied
source writes support the named premises without manually delivering callbacks.

Recorder precision remains narrow: the passive Node helper records unhandled
Promise rejections. The `hostErrors` observation is not an independent oracle
for every uncaught host throw. Vitest's reporters remain active, and a runner
error without the named native comparison receives no mutation-kill credit.
The holder receiver uses a quiet-task cut after synchronous fixture teardown;
asynchronous adapter cleanup remains outside its declared evidence. Awaiting
its exact cleanup Promise could state that completion boundary more directly,
but the review identified no current counterexample or required law change.

### Ordered-read reach lint correction (2026-12-01)

R17 repeats the current subscriber `0b71277c…` receiving checks: the real
React receiver passes 161 units, the Effect initial gate passes 869, and the
five neighboring core owners pass 4,049. Its native mutation checks retain
32 queued-health-retry and 22 ordered-read-retirement violations. These results
do not establish a green lint or type gate. Scoped ESLint stops at
`collection-cleanup-ordered-read-oracle.ts:262:51`, and the script therefore
does not run TypeScript.

The remaining diagnostic concerns `!readState.armed` after the driver assigned
`readState.armed = true`. TypeScript does not account for the getter's later
callback mutation at that program point. The check is also redundant in this
fixture: the only write of `readState.retired = true` first writes
`readState.armed = false`, and no code rearms the getter before reach is read.
The reach condition now checks getter preservation and actual retirement;
the exact snapshot/index scopes and public cleanup/operation comparisons stay
unchanged. This removes a redundant conjunct rather than suppressing lint or
accepting a new receiving path.

The definition changes from
`b211ac4dc4527c238946c9cb069388c5cd8c3d83cbe50dd94a3d2ba33865048a`
to
`e8d884430fb5b09f4d9cafe2c4c927c9f944ae1ef1c0e17cfeb438a7ea07f968`.
The 47-unit baseline, exact holder mutation, guarded replay, neighboring core
owners, scoped lint and package test types remain pending for this definition.
No production code, law, history axis, declared state or run budget changes.

### Strict root-progress receiving follow-through (2026-12-01)

R18 verifies the stricter root-progress definition
`01e4170e09f965b704ec640c14dcf465f2dd02f33ff3dc3d123f57dbcb1219f1`
against unchanged subscriber
`0b71277ce0aa3076baea8b439c76882fce8127ab984f50fe5089227e41416e2d`.
Its baseline passes 357 units. Fixed seed `2326` and random seed `1945798884`
each reach all 16 states in exactly 25 constructed histories per state, with
40 additional unrestricted histories. These counts now require both native
acquisition cycles to settle with their authored outcomes, including the
second success; they close the receiving-premise omission recorded above.

All four retained native controls again fail at their intended held cuts,
with 162 native violations each: classifying the root as lazy, ignoring its
loading transition, omitting the loading bridge, and retaining its resolved
bridge across the next replay. Calibration clean-run failures remain separate.
The first three judge the first held replay; the retained-bridge control judges
the second. No expectation or campaign budget changed.

The guarded progress replay executes property
`source-health.root-replay-progress` once at seed `2326`, path `0:0:0`, unit
`random seed: matching root truncate, 0 source rows, success then success/0`.
The clean witness completes six runs and passes; the forced-lazy mutation
completes one run and reports the native `first replay held` violation.
The guarded queued-health retry replay likewise executes once with definition
`da8e7b3be591ba88884951bab8a5d747c7b17288721a1f56a93ce62870572daa`,
seed `2326`, path `0:0:0:0`, and unit
`random seed: health-listener retry holds new root acquisition at width 1/0`.
Its clean witness completes 43 runs and passes; the unconditional-watermark
mutation completes one run and reports the native `retry fulfilled` violation.

The recovered R18 raw reports and
`db-replay-root-progress-r18-reach-1201.json` preserve the exact source pins,
counts, mutation edits and positive replay witnesses. R18 still contains the
preceding holder definition `b211ac4d…`; its known scoped lint error stops the
script before TypeScript. Thus the receiving and mutation results above do
not claim a green lint, type gate, complete changed-function census, or PR
readiness. The holder `e8d88443…` follow-through remains separately pending.

### Receiving and type gates after the holder lint correction (2026-12-01)

R19 completes the holder definition
`e8d884430fb5b09f4d9cafe2c4c927c9f944ae1ef1c0e17cfeb438a7ea07f968`
follow-through on Effect `96f1e8e…`, subscriber `0b71277c…`, Subscription
`0785c765…`, and demand controller `3d9ed0e9…`. Its input-pin receipt also
records strict root progress `01e4170e…` and root retry `da8e7b3b…`.
The 47-unit holder baseline passes. Fixed seed `2326` and random seed
`1611912058` each reach both width states in exactly 25 constructed histories
per state, plus 20 unrestricted histories. The exact retained holder-guard
deletion again produces 22 native `retirement` violations.

The guarded holder replay executes once with seed `2326`, path `0:0:0`, and
unit `random seed: indexed predicate retires a ready query while widening to 2/0`.
Its clean witness completes 91 runs and passes; the mutation completes one run
and reports the native retirement violation. R19 positively checks and reuses
R18's unchanged strict-progress controls and positive guarded progress/retry
replays. It reruns the five neighboring core owners: all 4,049 units pass.
Scoped ESLint passes, and the proper package test command
`node node_modules/typescript/bin/tsc --noEmit -p packages/db/tsconfig.test.json`
exits 0 with no diagnostics. The raw reports, input pins and
`db-replay-runtime-r19-normalized-evidence-1201.json` preserve these results.

These are source-pinned gates, not a complete changed-function census or PR
readiness verdict. A subsequently authored lower ordered-snapshot generation
fence changes Subscription from `0785c765…`; that repair has separate direct
and graph receiving evidence. It may make the older upper holder guard
redundant. The R19 mutation result cannot establish the guard's necessity under
that new lower implementation. Its current-context witness or removal remains
open until that interaction is reviewed and checked.

### Superseded replay receiving and oracle premise repair (2026-12-01)

**Law and authority.** ARCHITECTURE.md, Replay participants and failure,
Atomic window publication, and Ordered requests, continuation, and recovery:
replacing an acquisition or retiring its sync run cannot settle the current
replay early or suppress its complete-window publication. Retained finite
requests may jointly cover that window; a short initial prefix does not require
an additional acquisition when current applied replay coverage already fills
it. This repairs an enforcement premise, not the product law or public model.

The old checker equated `answer: refill` with an insufficient installed prefix.
An independent oracle review separated response width from eligibility. The
32-cell grammar now crosses Collection/Effect, indexed/unindexed loading,
held/immediate joined demand, second truncate/reload, and early/late initial
eligibility. All initially eligible late rows move atomically past the old
prefix to start repair. Initial request shapes and source rows show the prior
window was installed; non-aborted current replay entry followed by its awaited
applied receipt shows that the next modeled window reached the source. The
shared comparison checks settled rows, every publication and originating error
before the conditional refill premise. Every actual held cut remains checked.
The state name says `successor acquisition started`, which the recorder proves.

**Reach and GREEN.** R9 used the ordinary fixed/random campaigns, seed 2326,
unchanged 20 generated-run budget, five builders per state, generated-output
reach checks, and missing-state calibrations. Each of the 32 states reached at
least 25 histories in each campaign; the exact per-state counts sum to 820 per
campaign. Focused comparison: 653 GREEN. Complete ordered-work owner: 1,754
GREEN. Scoped lint and DB typecheck also passed. R9 snapshot SHA-256 pins:

- Subscription: `0785c765c9203aa4d0d1f490faba2af8289cd67d914a9ebf6651c6e6c61bf1c2`.
- Effect: `96f1e8ea39c996283c14b0325e9c6cd194b9963311be193247b6b02fc0c12e2c`.
- Collection subscriber: `e71dc7b885537b1e30c2fc499f1dde4e486b4cd0c46f0c8b1b8abbbefdaec844`.
- Ordered-work owner: `cef63bdcd661bde098d1f847eeb0d4160635d7f8a4aeb609646dfc624f9c2c6d`.
- Joined-replay driver: `aee629955042ef8860e85832af2d8d5802dbe70617c85a175693327ade50527f`.

**RED and controls.** Authored restoration
`this.handleTruncate(true, privateRows)` → `this.handleTruncate(true)` changed
the pinned Subscription source to
`7578b9821c99b0b92888c4c26631a0d3c94b4af3cf864ed8ee83bdb937b524aa`.
It caused 21 fixed-seed native failures at `settled window`, including indexed
and unindexed actual Effect receivers after a reload. The 21 random and 20
calibration failures remain separate and receive no kill credit. This is a
production-design restoration, not an AST mutation key.

Restoring the unconditional old `short` coverage/refill premise caused 81
fixed-seed native failures at `installed replay cannot fill the window` in
late-eligibility cells, for both receivers and replay replacement forms. Its
81 random and 84 calibration failures remain separate. That counterfactual
rejects lawful wider replay coverage; it is a checker control, not a production
mutation or mutation-key kill. Eight corrupt-public-window/publication
calibrations also pass in the ordinary run. The full model still requires the
same exact complete ordered window at each promised public cut.

Artifacts: `/tmp/db-replay-ordered-replay-gate-results-r9-1201/` retains source
pins, native logs, Vitest JSON, exact edits and complete reach counts. Commands
use one worker and select `ordered-work.superseded-source-replay` for the
focused run or the full `tests/query/ordered-work-oracle.property.test.ts`
owner, with coverage and typecheck disabled only in Vitest; the independent
typecheck runs separately.

**Current adjacent enforcement work.** A fresh source review then found that
the driver's `unordered && filtered` label could classify an unlimited `gte`
range as an exact-rank tie. The driver now records plain-data truth vectors at
all authored initial/replacement/moved/later ranks, their ±0.5 neighbors, and
outside extrema. The comparison derives the tie candidate scope from a
request accepting exactly one authored rank and rejecting all other probes.
An unlimited cursor suffix is not bounded merely by its cursor. Subsequent
post-replay repair uses these same observations. Four additional corrupt
filtered-range/cursor-suffix calibrations are authored. Native rerun and the
complete current ten-site Effect subscription-options census were not part
of R9. These finite probes distinguish equality
from ranges in this numeric rank-only grammar, not arbitrary real predicates.

R12 subsequently verified that observation repair: scoped lint and types,
657 focused units, and all 1,758 ordered-work owner units passed. All 32 states
again reached at least 25 histories per campaign (820 in each). The original
Subscription design restoration still produced 21 fixed-seed native
`settled window` failures. An ordinary supplemental checker test routes both
`eq(rank, 2)` and `gte(rank, 2) && lte(rank, 2)` through the shared
`isExactReplayRankTie` judgment and accepts both; a range and a predicate
accepting no probe fail. The primary oracle uses that same judgment, so this
test preserves expression freedom without a second classifier. The four new
wrong-range/cursor calibrations pass through the real replay comparison.
R12 test pins:

- Joined-replay driver: `255e8027de2e962afc12bf8c3af17fffbeffbc083e47e890463eaea2ddf7e45a`.
- Ordered-work owner: `c4fc73612db0cd66137c522f52240705ff2e4935035a41be61ce2a5c3a38d5c6`.
- Shared model/check definitions: `b901e6cb7b094677fe353f87a010d907e4a95efa3783ec3091e6f66b74af7e5a`.
- Ordinary checker controls: `ac3dbffc9a5abf8522180a512cf5ddea2e1ff459c4b62e794fb0e6a4a89fa17b`.

R13's guarded replay first exposed stale repository metadata: these generated
superseded-replay and signalled-page-gap properties still had enumerated
campaign status. It stopped before modifying production. Correcting their
`generatedConvertedProperties` entries fixed that enforcement path; this was
not a TanStack/oracles defect. R14 then directly ran property
`ordered-work.superseded-source-replay`, seed 2326, path `0:1:2:2`, unit
`random seed: effect/unindexed/immediate join/reload/early eligibility: successor acquisition started/0`.
The repaired source passed with one completed guarded execution and six runs;
the exact original-design restoration failed at `settled window` with one
completed failed execution and one run. The raw report's initial heuristic
`witness: false` searched the wrong log label; the separately parsed
`verified-replay-receipts.json` reads the actual `Oracle replay:` receipts and
preserves the successful and failed witness records. Full raw artifacts are in
`/tmp/db-replay-ordered-replay-gate-results-r12-1201/` and
`/tmp/db-replay-ordered-replay-guard-results-r14-1201/`.

R16 also repairs the complete-window work check's representation restriction.
An exact leading-rank candidate scope remains a tie scope under redundant
order or cursor metadata. Its alternative finite prefix must carry order,
have no cursor, request the expected width, and admit all probes of this
fixture's unfiltered root. The shared `isReplayRankTieScope` and
`isCompleteReplayWindowWorkScope` judgments judge candidate scope, not provider
exhaustion or complete tie coverage; the public-window model still judges the
actual complete result. Ordinary shared-checker controls accept equivalent
`eq` and `gte && lte`, an exact tie with a cursor and either order-metadata
choice, and the current prefix. They reject a cursor suffix, an unordered
finite prefix, a filtered prefix, and empty acceptance. All 3,037 combined
ordered-work and temporal owner units, the ordinary control, scoped lint and
types passed. The refetch flag remains checked in the known short repair
chain. Complete replay can already revalidate demand for ordinary refinement,
so this check adds no universal freshness flag requirement.

### Complete Effect subscription-options census and attribution (2026-12-01)

The `buildSubscriptionOptions` refactor reduces its complete AST scope from
20 sites to ten while preserving the accepted initial-snapshot, predicate and
stored-order contracts. Run `ede409122d1f` (R8) selected all ten current method
sites from Effect SHA-256
`96f1e8ea39c996283c14b0325e9c6cd194b9963311be193247b6b02fc0c12e2c`.
It discovered the compatible owners without an owner exclusion, passed all
ten owner-file baselines, and ran 14,291 unmutated tests twice (75.5 and 73.0
seconds) with zero nondeterminism. Its formal report says ten killed and zero
gaps. That report alone overstated two native-comparison attributions.

Eight sites had named native law failures. M500 and M501, the two conjunction
swaps in `includeInitialState`, instead had `(unnamed)` law entries. Direct
exact probes R15 preserved a `TraceAssertionError` at trace checkpoint zero;
they produced no `OracleViolation`. Their ordinary projection assertion was
not marked for `recordAssertionJudgment`, so it escaped the production driver
instead of reaching the native check. Those two outcomes are retained as
`unforwarded-comparison`, with the formal reported outcome separately stored.
They receive no native kill credit from R8.

The oracle repair marks only the existing independent projection comparison
with `oracleAssertion`. Production, expected observations and the semantic
model stay the same. On the identical frozen production snapshot, R16 rejects
both exact original mutant byte strings with `OracleViolation` at
`source readiness projection`, under the explicit owner law. The primary
`TraceAssertionError` stays as its cause. The clean selected trace passes,
both full owners pass their 3,037 units, and lint/types pass. This supplies
the two missing exact native kills; the other eight keep their original
evidence. It is a repository oracle-forwarding repair, not a claimed framework
defect or a gap allowance.

The mismatch is bounded lazy-demand work: one adapter acquisition is expected
at startup, while each conjunction mutant starts two. Readiness alone does
not explain that count. The R17 diagnostic probe evaluates actual request
predicates independently at parent IDs 2 and 3. Each clean main/twin source
starts one filtered request accepting only 2. Each mutant starts an additional
unfiltered request accepting both 2 and unrelated 3, followed by the keyed
request. The fixture has one source alias, one current parent/key, and no
refetch, retry or rekey at this cut. ARCHITECTURE's Demand grouping and Initial
demand authorize that keyed plan; the extra ordinary snapshot bypasses it.
The law prose now states this existing work promise. Exact counts remain
scoped to the undisturbed nonordered fixture; ordered or disturbed histories
judge only acquisition presence, and a provider's internal transport fanout
and independently owned requests have no one-transport promise here.

Artifacts: `/tmp/db-replay-demand-options-census-results-r8-1201/`,
`/tmp/db-replay-effect-options-attribution-results-r15-1201/`,
`/tmp/db-replay-effect-options-attribution-results-r16-1201/`, and
`/tmp/db-replay-effect-options-scope-results-r17-1201/`. The normalized R8
record preserves eight native kills and both unforwarded outcomes;
`/tmp/db-replay-effect-options-r16-native-normalized-1201.jsonl` supplies the
two exact native supplements. R16 source pins for the work-scope helpers and
controls are `22910e522c991d8d3f37bc412a71a7af5fb713e02b21faa2b9d5a6a28eec888f`
(model), `24e7383ae751c3106b6f20139b1276c8d20838c3b1febfd12d0e99b09ab6e558`
(owner), and `4ee39d2193c41e92da89844ca3e3cb2be0b354a88a5acc5802ac5b394ad1815b`
(ordinary controls). The temporal forwarding pin is
`abc375bcb216d913b20b47c54ea2bc59717b7fde1157932dbfbb5de75c1355e5`
before the subsequent prose-only bounded-work clarification. The R17 scope
recorder is diagnostic-only, restored its scratch edit, and earns no extra
AST mutation credit. These receiving runs use Subscription `0785c765…`;
the later lower snapshot-read fence requires the final integrated gate.

R18 verifies the clarified bounded-work statement on those identical exact
Effect mutants: the clean selected trace passes, both mutants give the named
`source readiness projection` violation, and scoped lint passes. The final
temporal owner SHA-256 is
`41fb4a0d7da5cb47d29f89756ad0b2dd432a65993707aef3b66b5341a8f22092`.
The actual receipt in
`/tmp/db-replay-effect-options-r18-native-normalized-1201.jsonl` retains the
owner hash, law string, exact mutant hashes and primary logs; these are
additional executions of the same two mutation keys, not two new sites.

For the superseded-replay oracle, ORC-001/002/003/005/008/009: the architecture
supplies authority, the unchanged
join/filter/sort/slice model supplies the independent result, and public
held/settled cuts remain explicit; recording extra source facts changes no
reference state. ORC-004/011/013: early/late eligibility is the distinguishing
neighbor; the old-checker counterfactual rejects an invalid identification of
eligibility with response width. ORC-006/015/016: native public failure,
calibrations and separately enforced generated reach run through the shared
model/driver/check. ORC-007: both campaigns and the guarded seed/path replay
above ran. ORC-010: shared failure-preserving cleanup
retains the primary comparison and releases held transports. ORC-012/014:
this is a controlled core-provider claim through actual Collection and Effect
receivers; real providers, frameworks, arbitrary schedules and other predicate
domains require their own receiving evidence. No allowance or framework defect
is asserted.


## Complete final-query function census v279, December 1

Run `e6a93ef06833` completed the complete AST ranges, including nested
functions, of `registerLazyDemandPlan` (7 sites), `processJoins` (119),
`analyzeJoinExpressions` (64), and `getActiveSource` (7). All **197 current
sites** have reproducible raw comparison kills; the native report records
zero gaps, crashes or unowned sites. It used campaign seed `2326`, one worker,
and source `joins.ts` SHA-256
`7c15e64c2fdc52941904faa4b09fef6ca64dd10013dc44785fdb9c9c2cf77d0c`.

This is still a **provisional report**, not final semantic closure. Two of its
53 baseline oracle files failed without a mutant: subscription replay
`reload-during-replacement` (543 of 2,592 units), and ordered-work Effect
`superseded-source-replay` (62 of 1,426 units). Those failing units judge no
mutant; no owner or comparison was excluded. Later component repairs need a
fresh baseline on the integrated snapshot. The active-source tie footprint
and complex diagnostic-priority authority qualifications above also remain;
a raw comparison kill does not resolve either challenged policy.

Stable-key reconciliation with v251 accounts for all 173 formerly killed
sites: 165 unchanged keys remain killed, six enclosing-statement keys reanchor
after removal of the redundant positive-weight filter and remain killed,
and two sites were deleted with that filter. The last two are not exact-key
retention claims. Eight current positive-key-emission variants fail their
comparisons; legal retained support has already elided zero contributions.

Local artifacts are `/tmp/db-final-query-v279-results/` and
`/tmp/db-final-query-v251-v279-retention.json`. The native `results.json` hash
is `4c13ae869ef1f687702c659f64e6d4d65ebf57d50e01a15a350fb3c80a959783`,
and `results.jsonl` is
`13ce8b8c4187c6c4ef76d34b40b10c71e1b8f9a8b574854d69dc65cdc2d14160`.
The complete selection and source pin are retained beside those reports.
No mutation allowance is claimed.


## Join diagnostics and cached-size argmin review v284, December 1

The authority review distinguishes malformed-plan admission from overlapping
diagnostic priority. Existing simple examples require errors 64, 65 and 67.
The catalog describes each message but supplies no priority rule for a computed
operand with several faults. The join-binding model now accepts generic
`InvalidJoinCondition` or a diagnostic that truthfully describes an authored
fault for those complex histories. Its new twenty-first form supplies the
previously missing simple pair of distinct available sources and retains exact
error 67. Explicit controls reject generic 68 and wrong 64 for that simple
case, admission of a malformed joined-only pair, lost valid bound-chain rows,
and two other untruthful complex diagnostics. Accepted-plan row comparisons
remain unchanged.

On unchanged production, the revised instrument passed **473 selected units**.
The production refactor then removed the redundant left-source diagnostic
branch: every remaining malformed pair is still rejected, and the exported
error class and its catalog stay available. This is a lawful diagnostic
simplification, not a bug-fix RED or a new error-priority promise. The stale
claim that generic 68 was unreachable is corrected. Independent source review
confirmed the remaining source-orientation cases and the simple diagnostics.

The same review rejected deleting the inner join's smaller-side optimization.
A legal indexed source history with one matching pair examines and delivers
one main row with both backend populations 8 and 64, cold or with one main
row retained by a peer. An always-main implementation instead examines and
delivers 8 and 64 main rows. Its requests also admit all 8 or 64 candidate
rows. Candidate scope is distinct from actual wire transfer: this controlled
provider can retain already installed rows. This is a concrete performance
regression under the established indexed-inner-join behavior; it is not proof
that law 12 mandates an optimal independent-subquery footprint.

`getActiveSource` therefore retains the same installed-cardinality argmin,
expressed as two candidates ordered by numeric size difference. Stable sorting
preserves the current joined-first tie behavior for all finite Collection
sizes. Either minimum remains a permitted implementation choice; this change
adds no mandatory tie or globally optimal transfer law. The two compile-time
candidate records and sort have a small allocation cost. Raw helper source
grows by 175 bytes; combined joins source shrinks by 134 bytes in this step.
Shipped minified gzip/brotli measurement remains the integrated size gate.

The candidate source, revised primary instrument, existing ordinary
biggest-collection checks and work probes passed **479 selected units**.
Source SHA-256 is
`b7f1e619ec1dd2d030a53d0483210ed975cf941fb81bbce559ba53780e3150ed`;
join-binding oracle SHA-256 is
`04a6c370d314470d571d7cd00fdf19892286db3e0d8ca38536c58bc6899c89a4`.
Artifacts: `/tmp/db-final-query-v284-results/` and the exact review patch
`/tmp/db-final-query-diagnostic-candidate-v284.patch`. Only the ended v277
scratch checkout was modified for the experiment, with source/test restoration
in an EXIT trap; no active audit checkout changed. A current complete census,
full-owner validation, types/lint and a generated unequal-size primary
work witness remain required. The old v279 raw census does not judge these
new function bodies, and no prior kill is silently reclassified as retained.


## Unequal-size inner-join work owner v285–v286, December 1

The primary cold-join owner now generates the established unequal-size indexed
inner-join planning contract directly. Four declared cells cross main/joined
larger installed input with one-row/complete peer warmup. A paired fixture
adds unmatched larger-side rows. The independent model computes the sole joined
pair from numeric key equality; actual provider predicates are interpreted
independently to find candidate scopes. It compares public rows, larger-side
candidate keys and local work at settled preload.

Five fresh constructed builders per cell and shared generated-output checks
enforce reach. Independent review found that the first reach predicate
`larger > smaller` could mislabel an incomplete complete-peer warmup. Before
execution, the draft was repaired to require exact signatures: one peer gives
1/0 installed rows, while complete peers give the authored population/1.
Four corrupted-signature calibrations preserve that distinction. Public
point-read/iteration and delivery counters are joined by a stored-prefilter
counter, because stored scanning bypasses public `entries()` and `get()`.
An explicit complete traversal calibrates that counter before measurement.

v285 ran no comparison: registration rejected the new property id. It is a
setup failure and gives no RED or mutation credit. v286 adds its property
registry and generated replay-owner entries, with unchanged law, histories,
model and comparison. The generated owner passes **93 focused units against
unchanged source 7c15e64c**, then all **5,442 units in three full owner files**
pass on source b7f1e619. Imported-code types and scoped ESLint pass. All four
states reach 27–29 histories in the fixed campaign and 26–30 in the random
campaign. Twenty missing-reach and four wrong-signature controls pass.

Two wrong source designs, always-main and always-joined for uncorrelated inner
joins, each fail **11 fixed-seed and 11 random native comparisons** at `larger
source candidates`. Fourteen calibration failures per design are recorded
separately and receive no native kill credit. A third control changes only
the receiving production driver: every indexed point read first traverses
stored rows, then returns the unchanged original point result. It preserves
the request predicates and rows, and fails **11 fixed and 11 random native
comparisons** at `larger local work`. Those comparisons run after the public
row and candidate checks; its smallest retained witness grows stored-prefilter
evaluations from two to three while point reads and delivered rows stay one.
This is end-to-end evidence for the work recorder, not merely a corrupted
recorded counter. It is not an AST production-mutation key.

Authority is the established indexed inner-join contract in `indexes.test.ts`
and the guide's stored first-equality candidate loading. Limits are strictly
unequal installed sizes, two numeric stored keys with explicit BTree indexes,
one matching pair, bounded populations/growth, settled core Collection preload
and controlled providers. It claims no tie direction, globally optimal choice
from partial cardinalities, correlated pushdown, backend scan or wire-byte
bound. The source refactor is lawful on the original model as well: no
production bug-fix RED is claimed.

Current cold owner SHA-256 is
`8cd5a4061fd821df9bee33a692bbe703fc7f554951af3c733b838b1468578312`.
The formatted direct compiler owner is
`9dc9ba9a660877ec29deb27b252d70625a8513abaf58c7f19e00631c1c6a839b`.
Artifacts: `/tmp/db-final-query-v286-results/`,
`/tmp/db-final-query-v286-native-summary.json` and
`/tmp/db-final-query-v286-reach.json`. The complete current four-function
196-site census, guarded shrink-path replay and integrated final size/lint
remain pending. No allowance or broad source-selection policy is asserted.


### Maintainer decision: synchronous emitEvents result, December 1

Decision `subscription-emit-result-2026-12-01` was explicitly approved by the
maintainer on 2026-12-01. Each `CollectionSubscription.emitEvents` invocation
returns `true` after synchronously invoking its own callback, and returns
`false` when it suppresses or privately buffers that delivery. An empty ready
notification counts as delivery. A callback that unsubscribes can still produce
`true`. A callback exception propagates; that invocation returns no Boolean.
A nested `requestSnapshot` or `requestLimitedSnapshot` callback belongs to the
nested operation and does not establish delivery by the enclosing emitEvents
invocation. This decision changes no API type, callback multiplicity promise,
source-publication order, or raw change-message metadata rule.

The primary reentrancy owner is being extended with operation-scoped causal
observations before any runtime change for this decision. Its generated
`subscription-reentrancy.emit-result` property records only each operation's
own callback, before authored callback reentry, and compares every emitEvents
result with that delivery. Fixed/random execution, reach, native return-site
controls, replay routing and final source-comment validation remain pending in
this decision entry. The earlier unresolved-Boolean notes above are historical;
this decision resolves that authority question and grants no mutation gap
allowance.


### Unequal-size guarded replay v288

The stored-scan receiving fault replays directly with campaign seed `2326`,
shrink path `0:1:1:1:1`, property
`cold-join.unequal-inner-input-work`, and unit
`random seed: main has larger installed size after complete peers/0`.
Exactly one requested test fails at the original `larger local work`
comparison; the same selected replay passes with the clean production driver.
Both runs skip the other 807 owner units. The failure shrinks to population
two and growth one, retaining the stored-prefilter work difference and the
correct public pair. Artifacts: `/tmp/db-final-query-v288-results/`.
This completes the new property's checked shrink-path interface, without
claiming another AST kill.

The current-source census v287 runs all 196 AST sites in the four final-query
functions, including nested functions, from coherent root730 snapshot SHA-256
`5efe5a7695ca8cebf1a3d0db0daea7809b1a7ccc5d270a0c543da65722a6af48`.
The base Vitest browser exclusion is inherited; no existing ready owner is
suppressed. A direct filtered process-tree inspection confirms that
`ORACLE_GAPS_BAIL` is absent in both wrappers, the audit runner, Vitest and
esbuild. Its report retains `bail-environment-check.json` separately from the
immutable checkout.

The completed v287 report has 196 raw rejections and zero tool-reported gaps,
but 32 rejections have `(unnamed)` assertion attribution. They are not
automatically named-law evidence: 164 records identify a native law. The
immutable root730 baseline also retains 22 setup failures from the stale
limited-snapshot index fixture in `subscription-reentrancy.emit-result`.
Those failed units judge no mutant; no exclusion or allowance closes them.
The other 54 owner files pass. The exact current IDs, canonical keys, edits,
positions and nested-function names match the r18 scope map. Raw reports,
including the setup failures, remain in `/tmp/db-final-query-v287-results/`;
`exact-key-reconciliation.json` and
`/tmp/db-final-query-scope-reconciliation-v287.json` distinguish the 32 raw
attributions from named-law judgments.

The direct v291 receiving probe preserves the exact AST operators for all five
fresh helper sites: returned expressions are evaluated before returning
`undefined`, and a dropped property does not evaluate its value. All five
reach the existing unequal-size law's `larger source candidates` comparison.
M303 fails 21 fixed and 21 random native units; M304–M307 each fail 11 fixed
and 11 random units. Calibration failures receive no native credit. The clean
property passes all 93 units before and after. Four previously unnamed keys
therefore gain named-law evidence; M304 already had it. The v289 glob failure
ran no comparisons, and v290's audit selection repeated the full owner's
attribution rather than selecting the requested property; neither adds credit.

The v292 receiving batch judges the other 28 exact sites with existing native
compiler, cold-join, route-context and index-work comparisons. Its clean gates
pass 2,882 units before and after. Ten sites reach named violations: M48,
M79, M80, M99, M118, M123, M124, M125, M187 and M298. The per-key unit,
checkpoint, source edit, report hash and log line are recorded in
`/tmp/db-final-query-v292-results/native-comparison-summary.json`; v291 has
the corresponding summary under `/tmp/db-final-query-v291-results/`.
The other 18 sites pass this selected native subset. Their original raw
rejections are preserved, and their primary receiving comparisons still need
named evidence. These results do not establish complete function closure or a
clean final receiving baseline.


### Causal emitEvents result enforcement, December 1

The approved decision `subscription-emit-result-2026-12-01` now has native
execution evidence. Runtime source is unchanged by this enforcement:
subscription SHA `32a6743acf451e0d22d4d966dd545a84684f6f1297fc3779f42deb626c42431d`
contains the ordered-snapshot owner's separate receiving repair; change-events
remains `a59268d2fe0667c34b824539a3bbf2a65054bc653a228dbef89022af02c6b471`.
The exact test/route snapshot is
`/tmp/db-replay-subscription-emit-pins-1201-r38b.json`.

The model states the approved relation independently of filtering and replay
branches. Every emitEvents result must describe its own synchronous callback.
The recorder wraps emitEvents, requestSnapshot and requestLimitedSnapshot in
separate operation spans. Callback entry marks only the immediate span before
user code runs. A nested snapshot callback therefore cannot make the enclosing
emitEvents appear to forward. A thrown Error retains identity against an
authored failure and records a throw rather than a Boolean.

Public source transactions, initial markReady and one held physical acquisition
supply ten receiving states. They cover forwarding/exclusion, private buffering
and later completion, empty ready delivery, earlier-subscriber or predicate
unsubscription, both nested snapshot paths, callback unsubscription, and
callback exceptions. No direct source-state mutation or return-value stub
supplies the outcome. This relation specifies no notification multiplicity.

`subscription-reentrancy.emit-result` passed all 205 native checks. Its normal
fixed-seed campaign uses 20261201 and its reseeded random campaign used 2326;
both retain the new property's 16-run budget. Five fresh randomized builders
per state preserve row counts one through three and finite numeric values.
Each campaign executed 266 histories. All ten states reached 25–28 histories
in the fixed campaign and 25–30 in the reseeded campaign. Every builder's
missing-state calibration passes.

All ten current `return-undefined` and `bool-flip` sites in emitEvents fail
natively at `emit result`, with no timeout, signal, or setup-error credit.
This includes both values at each of the five return sites. Callback exceptions
propagate in the ordinary source receiving path and produce no Boolean.
The first attempt omitted the explicit BTree index type for the limited path;
that configuration error is setup-only and supplies no product evidence.
The repaired driver creates its BTree index inside its cleanup scope.

An independent source review then challenged error attribution and receiving
premises. The causal stack, empty-callback observation, nested snapshot spans
and ten authored states distinguish all five return sites. The review found
that the direct-throw scenario could also accept an extra invocation rethrowing
a sibling's cached Error without its own callback. Owner SHA
`0dcf87eb66bba53aa27ea8ff63a0b7ce195c28cd7ae88633c3135d47a80e94ac`
requires a callback marker on each throwing span and adds that corrupted trace
as a bound calibration. Composed nested exceptions remain outside this
grammar; the repair introduces no universal exception-origin rule. The review
also moved completion-route and unattributed-callback checks under the measured
receiving-path law, so they do not prescribe an internal route for every valid
implementation. No further material source-review blocker was found within
these bounds. Execution of the repaired calibration, lint and checked direct
replay remained pending at that review; the 205-check result above belongs to
the earlier execution snapshot.

Artifacts:

- `/tmp/db-replay-subscription-handoff-results-1201-r38b/` holds the positive
  baseline, exact result-site plans and native comparison logs.
- `/tmp/db-replay-subscription-emit-normalized-1201-r38b.jsonl` supplies ten
  stable-key native kills with original and mutated source hashes.
- `/tmp/db-replay-subscription-emit-reach-1201-r38b.json` preserves per-state
  campaign reach.

The replay registry and manifest route the new property to the existing primary
reentrancy owner. This controlled-core evidence claims no external provider,
framework scheduler, general callback count, or raw previousValue policy.
Shared dependencies still come from the r31/r35b frozen overlay; current global
coherent-head validation remains separate. The source method comment is to be
batched with the pending internal simplification after its independent gates.

Pinned reentrancy owner: `89966e41d98e4ca09e08fd64bd3e0de1e52d71930a6b927927a3d42c4c1be752`.


### Current compiler scope accounting against working ledger r18

At joins source b7f1e619, the changed outer-function ranges contain **235**
current AST sites. This comprises the final-query agent's four ranges (196)
and the separately audited `processSource` range (39). Their exact current
IDs, canonical keys, operator/edits, prior native IDs, named comparisons and
source pins are enumerated in `/tmp/db-final-query-scope-reconciliation-r18.json`
(SHA-256 `2dbaa15d89a00aee9725b7509e063f9709d8fc1c8ee4b1c51b030ddc5735b73c`).
The totals below are scope accounting, not closure shorthand.

| Current outer function | Sites | Prior evidence and current obligation |
| --- | ---: | --- |
| `registerLazyDemandPlan` | 7 | All seven v279 raw kills; complete function text is identical. |
| `processJoins` | 119 | All 119 v279 raw keys and edits match; complete outer text, including the nested role and join functions, is identical. |
| `analyzeJoinExpressions` | 60 | All current keys have prior raw v279 kills, but the function and truthful-diagnostic judgment changed; v287 must judge them again. Four old diagnostic sites were removed. |
| `processSource` | 39 | All current keys match v257 native kills, with independent complete-body and relative-offset proof. |
| `getActiveSource` | 10 | Five prior keys retain their unchanged prefix; five argmin record sites have no prior exact proof. The two old ternary sites were removed. All ten await v287. |

AST function-text SHA-256 pins establish the unchanged bodies:
`registerLazyDemandPlan` is
`2a310959560f590ac73a8f198dd65edca31e595816c05522b778a106af360bd3`,
`processJoins` is
`0caae6a78f1f27a951a8cfd45ea9dd759b60debf68146be2ece9dfa86fadd323`,
and `processSource` is
`45559aecf749d5a22a45fee265fd3902b1d67d6286d0d4d057d1c01c879c67c3`.
The current/prior body hashes and exact offsets are in
`/tmp/db-final-query-current-bodies-r18.json`, hash
`032a1bae30dd271c9a6ae1253e6797f999db5fdfe4d489ef2cc21c90a6283bcf`.
The peer source-boundary proof is
`/tmp/db-process-source-v257-b7f1e6-body-proof-1201.json` and retains its exact
v257 source archive and raw native report. Whole-file hash changes alone
therefore do not silently transfer source-boundary obligations to another
tranche. Current owner validation remains required.

The same reconciliation additionally enumerates the collector's 61 current
sites at byte-identical whole builder source
`11be47542b77ca5caa97a51d1fb9593e80d669b754da19b506ff5507135a108f`.
The current `compileRef` scope is **33**, not the older v203 count of 35.
Its later v251 native source pin exactly matches current
`c051cfd46e9a1a6b8eedfbd79f81a27328b71ec0b28d45784549e4a3f4379ff7`:
32 old keys remain, three old local-classifier sites were removed and the new
`readsAuthoredSelected` call has its own native grouped-parent-binding kill.
All 33 selected evaluator sites have raw v251 native kills. The copied v251
raw report contains 188 completed rows from a 296-site multi-scope selection;
this establishes that evaluator scope, not completion of the unrelated
ordering scope. These 94 collector/evaluator rows remain distinct from the
235 joins rows.

### Effect source diagnostic reach enforcement follow-through

The diagnostic law and its authority remain unchanged: the public
`onSourceError` callback receives the documented Error for its build mode,
source Collection ID and stopped status (catalog codes 134 and 135). This
follow-through repairs enforcement of the existing eight admission states;
it makes no product-law or production change.

The earlier section's measured five histories per state came from one
constructed builder per state. The current grammar supplies five fresh
randomized builders per state. It preserves the original eight unit names and
seed offsets and appends the other 32 builders. The checker retains each
builder's original admission-state obligation separately from its resolved
actions. Forty bound missing-state calibrations cover every builder. Another
calibration changes a generated construction from loading error to ready:
the actions and diagnostic model then agree, but that history cannot satisfy
the original loading-error obligation.

On unchanged Effect source
`96f1e8ea39c996283c14b0325e9c6cd194b9963311be193247b6b02fc0c12e2c`,
owner SHA-256
`7c722b7a0c1ad87ce3b170e0026bcd4d3260bf37665b693bfbf95789b9641b1f`
passes all 166 selected checks twice, with no nondeterminism reported.
Native report `9db2d86b72cf` retains all three historical kills: M151 removes
the production cleanup Error message, M152 removes its Collection ID, and
M177 replaces the stopped-source Error with undefined. They fail the shared
`source diagnostic` comparison on the original production/cleanup-pending
and development/loading-error units. These are three exact native mutations,
not a complete Effect mutation census.

Each of the two clean baseline runs reports the following counts in both its
fixed-seed route and its seed-controlled random route:

| Admission state | Histories per route |
| --- | ---: |
| development / cleanup pending | 25 |
| development / loading error | 26 |
| development / crashed | 26 |
| development / ready | 26 |
| production / cleanup pending | 26 |
| production / loading error | 27 |
| production / crashed | 27 |
| production / ready | 25 |

The mutation runner's `--seed 2326` also reseeds its random route. Those counts
establish reach in the reproducible mutation run; they are not fresh unseeded
campaign evidence. A normal unseeded run remains a separate gate. The exact
message model, production driver, fixed seed 2326 and eight-run budget stay
unchanged.

The checker-origin ablation recomputes the required state from the modified
actions instead of retaining the construction's original obligation. Its
new calibration is RED with `but the check passed it`. Restoring the retained
obligation makes the full selected owner GREEN. This RED diagnoses an oracle
enforcement gap; it is not a production-bug RED. Scoped TypeScript, scoped
ESLint and the targeted `pnpm lint:changed` all pass.

The launch command is `bash db-effect-source-diagnostic-reach-1201.sh
<immutable-overlay> effect-source-diagnostic-reach-1201`; it invokes the pinned
three-site native census and then the isolated checker ablation. Recovered
raw results, source pins, native mutant keys, clean traces and ablation output
are under
`/tmp/db-effect-source-diagnostic-reach-results-1201-root/effect-source-diagnostic-reach-1201/`.
The parsed clean reach summary is
`/tmp/db-effect-source-diagnostic-corrected-reach-1201.json`, SHA-256
`bb177dc775578b15595d048e8f7d512b15e4d789ef0629da106791d10b0522ae`.
The limits remain one controlled eager source in Node, stopped or completing
cleanup before Effect subscription admission, plus a ready control. This
judgment does not establish browser or provider behavior, and grants no
allowance for other Effect mutation gaps.

### Layered publication calibration and native subscriber evidence, December 1

The layered includes owner now drives positive histories and compares the
public reads, callback rows and batches at each named cut. It checks the
order and number of synchronous plain-write checkpoints. The eight
combinations of direct or joined Q1 and four Q2 shapes each run a plain-write
sequence and an optimistic confirmation. Direct pass-through also runs
rollback. The source ledger supplies authored rows to the independent map
recomputation.
The callback log captures each layer's own installed rows. Existing generated
property IDs, value ranges and budgets still run through the same production
driver and comparison.

The old transient-tear, callback-only-tear, confirmation-sides and
missing-callbacks registrations mixed checker faults into the production
portfolio. The positive histories now have 42 bound calibrations. Each
requires its selected clean production history to pass and then corrupts
only one captured public observation. A difference must identify the cut
and the failed row, batch or callback-reach comparison. Plain writes test
the synchronous read and callback cuts while confirmation and rollback
test both sides of their settlement. The clean owner passed 204 tests at
owner SHA-256
`608437a375d121180c2dd85d9d6201e9fb3c11274d622fc0fba07daa8224f5c3`.
The bounded layered evidence covers inline children, controlled writes and
the listed query forms. Collection-valued children and provider schedules
use their respective receiving owners.

The prior report credited subscriber M17 only through the optimistic
missing-callback calibration. Its archived row has an unnamed law and no
pinned source hash or raw native comparison. The exact current mutation
changes the outer optional-chain token at offsets 4233–4235 of
`collection-subscriber.ts` on source SHA-256
`0b71277ce0aa3076baea8b439c76882fce8127ab984f50fe5089227e41416e2d`.
The literal mutant SHA-256 is
`90df34f023a50f050522c691991994c1ce2e3b3d6c52c684b191dad8feefe1c4`.
It turns an acquisition settlement without an abort signal into an
unexpected host TypeError. The ordinary layered rollback surfaced this
through its test utility as a rejected driver Promise. The on-demand
initial-root generated unit, which supplies a signal, passed with the mutant.

The existing source-health law requires root loads to settle through receipts
and health. Its production histories observe the host from initial source
admission through quiet settlement. The same selected suite passed all 11
tests on the pinned clean source. With the exact mutation, nine overlap units
passed and the generated ordinary and required-history properties each
reported a native law violation at `source lifecycle host settlement`. The
generated ordinary path shrank to a direct root with no suffix at seed
`54606757`, path `0:0:0`. The required-history fixed campaign at seed
`20261029`, path `0`, failed the same comparison. The ordinary shrink
also replayed through the checked replay CLI against the clean and mutated
sources on the Group Arclet. Each witness recorded one execution. This is
evidence for the Node host receiving path with a missing abort signal.
The calibration registrations grant no production mutation credit. Logs
and the exact mutation mapping are in
`/tmp/db-replay-publication-m17-source-health-v4-1201-results/`,
`/tmp/db-replay-publication-central-v6-1201-results/`, and
`/tmp/db-replay-publication-m17-normalized-1201.jsonl`.

The retired test-only IDs were removed from both registry tables. The five
selected central replay manifest checks passed on registry SHA-256
`6139508aed5f1bf80b41246659433e7278d2d012b18b1374da5d5cfc82865218`
and manifest SHA-256
`aca16fcc1396cb83349fe83646c176a8bba41dcf052fadf6d3ca5e3463145a46`.


### 2026-12-01 subscription native controls and isolated reductions (r37d/r38c)

The frozen r37d snapshot uses subscription SHA `0785c765c9203aa4d0d1f490faba2af8289cd67d914a9ebf6651c6e6c61bf1c2` and change-events SHA `a59268d2fe0667c34b824539a3bbf2a65054bc653a228dbef89022af02c6b471`. Eleven exact native controls now reject at their intended comparisons: constructor error options M24/M25/M26 (`acquisition settled`); no-demand constructor readiness M50 (`idle restart`); no-demand reload M75/M77/M78 (`idle reload`); forced replacement M81 (`replacement admission`); deferred demand reset M174 (`deferred successor deferred`); synchronous newcomer pending removal M201 (`settled`); and post-unsubscribe predicate admission M638 (`source publication`). This is coherent frozen-snapshot evidence, not current whole-branch closure.

Both isolated reductions passed the seven-owner 9,938-test gate: removing the constructor's queued replay-object identity check (candidate subscription `3fe1ac1e6606647f6866719d55dd487b36b76bd447f3685759cf808babb55d80`), and expressing the optional previous-row filter as `previousValue && filterFn(previousValue)`. The constructor helper still checks the sync run and current acquisition before acting. The filter result has only truthiness consumers. Neither candidate was adopted while the real-browser receiving conversion was pending. The first native filter mutation after the fallback reduction failed outside a comparison; it receives no kill credit. The membership recorder was then extended to represent unexpected publication errors as observed data, while its independent model continues to require no error.

The final strict Boolean owner (before a diagnostic-only TypeScript correction) passed 206 tests on subscription SHA `32a6743acf451e0d22d4d966dd545a84684f6f1297fc3779f42deb626c42431d`, and all ten exact `emitEvents` Boolean return sites failed natively at `emit result`. The approved authority is decision `subscription-emit-result-2026-12-01`. Guarded replay initially stopped at inconsistent snapshot registry inputs; those setup failures receive no product or replay credit. The corrected registry and final owner receive a separate checked-replay gate.

Artifacts: `/tmp/db-replay-subscription-handoff-results-1201-r37d/`, `/tmp/db-replay-subscription-handoff-results-1201-r38c/`, and the 21-row native-control normalization `/tmp/db-replay-subscription-native-controls-normalized-1201-r37d-r38c.jsonl`. Each exact plan records the original mutation, applied coordinates, base hash and mutant hash. These controls do not close the remaining private-buffer invariant or raw previousValue-presence gaps.


### 2026-12-01 final subscription campaign registration and checked replay

The reentrancy owner is frozen at SHA `6a6dbe114c8f2b39b7447ae44c82e79623bf49771fb027b714bc017fbd1ce1f7`. Its final diagnostic-only correction uses the framework's typed actual/expected difference fields. The r39d Boolean baseline passes 206 checks, and r38e re-kills all ten exact current Boolean return mutations at `emit result`. The real checked CLI `node --import tsx tests/oracle-replay.ts tests/collection-subscription-reentrancy-oracle.test.ts --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false`, with property `subscription-reentrancy.emit-result`, seed `20261201`, path `0:1:1`, and unit `random seed: earlier subscriber unsubscribes target/0`, runs exactly one clean history successfully and reproduces the exact return mutant's native `emit result` failure. Scoped TypeScript passes and `pnpm lint:changed` passes. Results and logs are in `/tmp/db-replay-subscription-handoff-results-1201-r38e/`.

The publication owner at SHA `55647bd5beacbec47ec19c17a36f2107f2c2db18a959b8f7943043994261accc` contains no plain test registration. Its former signed-zero census is now fixed input to the existing independent publication model, driver and assertion transport: the original sampler, fixed seed `1657005`, `60 * multiplier` budget, history order and signed values are retained. The generated property retains `runs:60` and that fixed seed. A structurally shrinkable direct-command form accepts the same bounded language as the insertion grammar (1–20 lifecycle commands and 1–5 source writes). Five fresh prefixes keep every lifecycle suffix command and at most three source suffix writes, then prepend opposite-zero writes. Reach checks the actual callback update, its prior value, and the resulting public signed-zero row. Each builder reaches five histories per campaign: 25 required constructions, with another 13 fixed-seed and 8 reseeded-random generated hits in r39d. All five missing-reach controls pass; the complete property passes 145 checks. No publication model semantics or authored assertion transport changed. Independent source review found no remaining blocker after the source-write bound correction.

The membership property passes 1,045 checks. Its recorder preserves unexpected publication failures as data, alongside actual rows and events; the independent model still requires no failure. On the isolated fallback candidate `768e2a36fa6967096e4067d53547a67578fe2577b49b49dd2244db78f953d232`, every one of the 30 current `createChangeFilter` mutation sites fails natively at `source membership`, without runtime/setup/timeout credit. Exact plans and results are in `/tmp/db-replay-subscription-handoff-results-1201-r39d/`; normalized classification is `/tmp/db-replay-subscription-filter-normalized-1201-r39d.jsonl`.

The broader r39c seven-owner candidate run reports 34 failures in the newly added `subscription-lifecycle.ordered-read-reentry` and its clean calibration paths, with subscription source still `32a6743a`. Those are current open ordered-request counterexamples being repaired by that owner. They are neither filter kill credit nor a green integration gate. The source reductions remain unadopted until the coherent full gate passes. This record does not close the private-buffer invariants or raw insert previousValue-presence question in `filterAndFlipChanges`.

### December 1: nested ordered selection and the no-resend law

The unchanged limited method can resend a key published while its index
executes an authored predicate. The new
`subscription-lifecycle.ordered-read-reentry` property receives this through a
real ascending BTree index. Its 32 constructed states cross prefix/cursor
requests, ordinary/ordered nested snapshots, all/first/last/empty nested
selections, and reentry on the first or second candidate. Three through five
distinct-ranked rows keep the later candidate reachable. The getter always
returns true; its one effect is the nested public snapshot request. The driver
records complete nonempty callback batches, payloads, duplicate occurrences,
provider-call count, the outer result callback and unexpected errors at method
return. Empty callbacks, source writes and provider schedules retain their
existing owners.

The accepted authority is the method's explicit no-resend Note 2, ordinary
snapshot no-resend, and Collection per-key causal batches. An independent
source-only oracle review found no authority for requiring an overlapping
outer local selection to refill its width after an inner publication. The
historical requested-number-of-unseen account concerns provider capacity;
sequential selection does not resolve this concurrency choice. The initial
r1/r2 exploratory models required fresh filling and their results are retained,
but that stronger expectation supplies no product authority. Before production
changed, r3 instead checked complete permitted traces for both the original
prefix with inner-published keys subtracted and a freshly filled unseen prefix.
For all/last/empty these traces coincide. For first they differ by exactly one
continuation row, so there is no intermediate prefix length in this grammar.
The checker chooses one whole explanation; it cannot mix fields across them.
The existing exact sequential-selection owner remains unchanged.

On subscription SHA-256
`32a6743acf451e0d22d4d966dd545a84684f6f1297fc3779f42deb626c42431d`,
the reviewed r3 owner
`5b5b7123222d8aa4ad150d9bfdc865157429cc425edc8605d9a3a6dd1ee743dc`
reports 50 native `returned` no-resend violations and 16 calibration clean-run
refusals. The latter receive no kill credit. All 229 neighboring limited,
retirement and live-query retirement checks pass. The smallest retained trace
uses base zero, three rows, a prefix request, and an ordinary nested snapshot
of all rows at the first candidate. Its fixed campaign seed is 20261201 and
shrink path `0:0:0`. The inner publishes every key, then the outer repeats a
key. Later-candidate histories also expose already selected keys becoming
public before outer reservation. The raw reviewed-law RED is
`/tmp/db-replay-ordered-read-reentry-r3-results-1201/`; r1/r2 exploratory
records remain at their corresponding paths.

The repair filters the fully materialized candidate messages against the
current sent-key ledger before reservation. Both sync-run retirement fences
stay in place. It adds no retry, queue or lifecycle state. Subscription
`4ed296a1ebbb2a397045bfdea6dc019cf3b52768a0629fb65a3cd3a52b691d2a`
passes all 426 selected receiving checks with that same r3 owner. The new
property contributes 197 checks. Each of its 32 states reaches five histories
in each fixed and unseeded campaign, apart from the additional 24 unrestricted
histories per campaign. The fresh unseeded campaign uses seed `-232735066`.
GREEN and the full immutable source/test inventory are at
`/tmp/db-replay-ordered-read-reentry-r4-results-1201/`. The existing
limited-snapshot model agrees before/after extraction on all 28,560 enumerated
parameter combinations in the parity check; that check does not prove the new
law. The parsed reach evidence is
`/tmp/db-replay-ordered-read-reentry-reach-summary-1201.json`.

The full seven-owner receiving gate, native original-defect and current-key-only
mutants, checked seed/path replay, and complete current ordinary/limited-method
census run separately as r6. The census uses one context and default bail. It
selects every current mutation in both methods from the same frozen source and
test inventory. Those results remain pending; this entry claims the bounded
RED/GREEN evidence above, not current-method or cluster closure.


### Joined Effect settlement receiving instruments, December 1

The ordered-work oracle owner now registers two additional generated receiving
properties through the companion
`packages/db/tests/query/effect-joined-settlement-oracle.ts`.
The frozen definition SHA-256 is
`0b35e87c89b2bb2c8608b764fd4ac2582fcdedaa8cd11a6f210b0c000a9e6ec9`;
the owner SHA-256 at handoff is
`f619a5b488f9efc614fdfe0c4bad26b58893e90846a386d7d0fc0b9099c7098c`.
Effect production remains
`96f1e8ea39c996283c14b0325e9c6cd194b9963311be193247b6b02fc0c12e2c`.
These are authored instruments awaiting Arca execution. This entry grants no
baseline, reach, mutant, replay, or production-repair credit.

`ordered-work.effect-empty-joined-replay` checks the existing empty joined
replay promise in ARCHITECTURE.md, Ordered requests and Atomic window
publication. An indexed eager root has one through three rows. An empty
on-demand child supplies the anti-join. After an Effect health callback
positively witnesses its post-ready gate, only the child truncates or reloads.
Every root row changes its selected tag while the child's native acquisition
stays pending. The held prefix owes no callback; successful empty settlement
owes the exact root updates, including previousValue. Reach requires the real
subscription to be loadingSubset while held and ready after actual success,
plus the appropriate unchanged or advanced sync-run count. An unrelated graph
input after settlement cannot supply the wakeup in this history.

`ordered-work.effect-post-ready-skip-refill` checks EffectConfig.skipInitial
and ARCHITECTURE.md, Mutation boundaries and initial readiness and Atomic
window publication. Normal and skip-initial Effects read one indexed
on-demand root and one eager marker Collection. Both public readiness gates
are witnessed. Deleting the first eligible marker starts ordinary finite root
refill, without changing root order or requesting refetch. Both Effects owe
the same departure while the refill stays pending, then the same successor
entry when its rows apply before Promise fulfillment. Actual distinct source
subscriptions, finite ordered requests, applied successor rows, un-aborted
pending Promises, and successful outcomes establish the receiving premise.
The ordinary Effect emits its initial rows; skipInitial suppresses only those.

The shared independent model filters and sorts authored arrays, takes the
window, and differences complete public rows by key and selected value.
Production acquisition helpers do not compute its expected answers. Raw
callback batches retain duplicates and transient deltas. Comparisons flatten
cumulative prefixes and ignore only event order within each named cut; the
scope does not promise callback-batch partition or exact reaction counts.
The driver never clears its raw callback history. Resource cleanup uses the
shared withHistoryCleanup transport and copies observed row fields before
cleanup can change them.

Each state has five fresh constructed builders that retain random starting
IDs and tags. WeakMap obligations bind their generated outputs to actual reach;
missing-state calibrations cover every builder. Bound wrong-event controls
remove settled root updates or ordinary held departures from otherwise clean
traces and pass those corrupted observations to the same comparison. Both
properties retain runs:30, fixed seed 2326 and the random campaign.

| Requirement | Authored evidence and remaining execution |
| --- | --- |
| ORC-001 | Existing Effect and live-query architecture authority; no product law changed. Controlled Node scope excludes provider and framework claims. |
| ORC-002 | Independent filter/sort/window and keyed delta model; production response helpers occur only in the production driver. |
| ORC-003 | Opening contract, local model explanation, legal histories, real Effect entry, callback recorder and named cuts remain visible in the companion. |
| ORC-004 | Reconstructs empty settlement without child deltas and later ordinary refill. Removing truncate/reload loses the same-run/new-run distinction; removing pending/applied/settled cuts loses timing distinctions. Widths 1–3 and random IDs/tags bound the domain. Zero width, root replay and failure recovery are outside these instruments; a history without actual held acquisition or post-ready gate cannot earn reach. |
| ORC-005 | Real createEffect, public source sync writes/reload, health callbacks and subscription status supply the receiving path; execution pending. All source facts needed for expected rows are authored and delivered before their promised cuts. |
| ORC-006 | Bound wrong-event controls and exact production controls prepared; no unexecuted control is a kill. |
| ORC-007 | Fixed/random registration and replay metadata added. Actual campaigns and checked path replay pending. |
| ORC-008 | No production-like state machine added. Complete before/after rows suffice for this bounded delta computation. |
| ORC-009 | Callback prefixes are cumulative events after the initial offset, not a Collection publication. Native request settlement, sync-run identity and subscription status retain their glossary meanings. |
| ORC-010 | Shared cleanup retains primary/secondary diagnostics and releases native holds, Effects and source Collections; execution pending. |
| ORC-011 | No additional shared semantic-fault hypothesis identified. The normal and skip-initial receivers additionally compare to one independent model. |
| ORC-012 | This table records the authored instrument only. Required native baseline, reach, mutation and replay evidence remains pending. |
| ORC-013 | Held versus settled empty replay distinguishes a missing wakeup; initial versus post-ready skipInitial behavior distinguishes an inverted initial gate. Native execution remains pending. |
| ORC-014 | No real-provider or browser-host conclusion is made. |
| ORC-015 | Fresh constructed outputs, WeakMap obligations and missing-state controls are supplied. Measured per-campaign reach remains pending. |
| ORC-016 | Both properties register only through oracleProperty and share the same model, driver and comparison for generated histories and bound calibrations. |

The parent-dispatch helper is
`/tmp/db-replay-effect-joined-settlement-native-proof-1201.py`, SHA-256
`6fc27a713bf61bd42556dd953a4a8d191943a5564106677c6914aec8a7e152c8`.
It accepts isolated checkout, report directory, and optional empty/refill/all
selection. It runs unchanged production first, preserves each exact mutation
and source hash, and restores production in finally. Its parser separates
ordinary FAIL blocks from calibration blocks. Only native OracleViolation
causes at settled (empty replay) or held/applied (ordinary refill) earn
intended-cut mutation credit. Setup failures, host errors, timeout and
calibration clean-run failures receive no such credit. Seven ready-listener
controls and the inverted skipInitial guard are prepared. Eager joined-child
receiving paths remain outside this new bounded instrument; the parent audit
continues to own any broader Effect.start closure claim.

### Effect diagnostic fresh normal-campaign gate

The separate unseeded normal run completes the pending campaign gate above.
It runs the same immutable owner `7c722b7a` and unchanged Effect source
`96f1e8ea`, with the oracle seed/path/property/unit environment unset. The
runner logs fresh campaign seed **718776587** and passes **166 checks** in
3.64 seconds. The other 37 file tests are outside the selected diagnostic
property. The fixed campaign keeps seed 2326 and its eight-run generated
budget; the fresh campaign uses the same grammar, production driver and check.

| Admission state | Fixed campaign reach | Fresh campaign reach |
| --- | ---: | ---: |
| development / cleanup pending | 25 | 25 |
| development / loading error | 26 | 26 |
| development / crashed | 26 | 26 |
| development / ready | 26 | 26 |
| production / cleanup pending | 26 | 26 |
| production / loading error | 27 | 25 |
| production / crashed | 27 | 27 |
| production / ready | 25 | 27 |

Each campaign completes forty constructed units, with five bases each, and
one eight-run generated unit. These fresh counts supplement the prior mutation
run; its three exact native kills, two clean 166-check runs, original-state
checker-ablation RED, scoped types and lint results remain unchanged.

Raw normal output is
`/tmp/db-effect-source-diagnostic-normal-unseeded-1201.log`, SHA-256
`60a9526e3d39e026171bd90f7da604abf7933d8a0b04757b6c765f4c8fdd7a67`.
The final combined parsed reach summary is
`/tmp/db-effect-source-diagnostic-corrected-reach-final-1201.json`, SHA-256
`a49d170d9bbc9575ef707287d4c819b8b519b50afd742b5a437c5bc551d86df2`.
The earlier parsed reach artifact retains its earlier contents and hash. The
updated evidence index is
`/tmp/db-effect-source-diagnostic-reach-evidence-index-1201.json`, SHA-256
`570d20cfb0d1a0e3b03d3fd0649ae20cdb349cffdb3bf6e4bc8dc76d6bba1c16`;
it retains the preceding index separately. This closes the diagnostic
reach-enforcement follow-through within its declared Node/control-source
boundary. It does not assert full Effect mutation closure or extend that
boundary to a browser or provider.

The r6 seven-owner receiving baseline passes all 6,661 checks. Scoped
`pnpm lint:changed`, ESLint and the focused TypeScript program are GREEN on
the same frozen source/test inventory. Removing only the final sent-key filter
restores the duplicate defect and fails the native `returned` comparison;
its mutated source hash is
`88c06ee886dc51d9cbd981566925e0ccc0b354e918e9b958081e518ba9832142`.
A second design checks only the current predicate candidate after evaluation,
while omitting the final filter. Later-candidate reentry still publishes earlier
selected keys, so this design also fails natively; its source hash is
`5b65920daf1b982dfaf29314382630c505cedcc15369651bf0e634309905c466`.
The checked replay runs seed 20261201, path `0:0:0`, unit
`random seed: prefix: nested ordinary: all: first candidate`. It records exactly
one execution and one history on clean source and on the original-defect
mutant. Clean passes; the mutant reports the same no-resend violation at
`returned`. These controls are at
`/tmp/db-replay-snapshot-current-r6-results-1201/native/`. The complete fresh
census selects 197 sites: 106 in `requestSnapshot` and 91 in
`requestLimitedSnapshot`, with no historical exclusions. It remains pending.


Before dispatch, the refill authority citation was corrected to the actual
ARCHITECTURE.md heading, Atomic window publication. No executable expectation
changed. The dispatch module SHA-256 is now
`cd14ef6d9ef75502e2bc3ca312732b28aec251180f3e53e85c5fa706ee839a92`;
the owner and native-control helper pins above are unchanged. This supersedes
the authored module pin only and still grants no execution credit.


## December 1 Effect dependency and partial-startup receiving gates

R20 ran on Effect `96f1e8ea39c996283c14b0325e9c6cd194b9963311be193247b6b02fc0c12e2c`,
CollectionSubscriber `0b71277ce0aa3076baea8b439c76882fce8127ab984f50fe5089227e41416e2d`,
and CollectionSubscription `32a6743acf451e0d22d4d966dd545a84684f6f1297fc3779f42deb626c42431d`.
It ran native controls before any production candidate. The dependency model
recomputes the complete raw/derived join from authored source versions; it
checks every callback snapshot and all delta values/previous values. The
startup-unwind model separates the initiating startup failure from spurious
source errors delivered after retirement starts. Both enforce existing
publication/cleanup laws; neither changes a law.

| Receiver | Clean baseline | Native wrong-design rejection | Other failures |
| --- | --- | --- | --- |
| `graph-turn.effect-dependency-publication` | 137 GREEN | Each exact M160/M162/M163 has 32 campaign failures at `updated`; each also has 21 calibration clean-run failures, recorded separately | 0 |
| `collection-cleanup.effect-startup-unwind` | 70 GREEN | M146 has 12 campaign failures at `startup unwind settled`; 7 calibration clean-run failures remain separate | 0 |

The dependency campaign seed is fixed 2326 and random -236657343. Each of its
six source-order/row-count cells reaches 25 constructed histories in each
campaign, plus 30 generated histories. The unwind seed is fixed 2326 and random
-1170075279. Each of its three causal modes reaches 25 constructed histories
in each campaign, plus 30 generated histories. Missing-state controls check
each builder's actual receiving evidence. R20 used dependency module
`1c4348d7373bf1739fa66e3ad079a4985914f79e9de82cdb399ab122324ea424` and
unwind module `7a487a97ec3b676e3a1fee0535a57009354ec70050730e87374135f8a216cf7c`.

The first dependency helper counted nested calibration causes in its combined
checkpoint list. An independent pass over ANSI-stripped Vitest FAIL blocks
now excludes all calibration blocks from native credit and gives the table
above. The repaired helper keeps native, calibration and other failures
separate. This was a local evidence-classification repair, with no evidence
of a TanStack/oracles defect and no allowance. Raw logs are under
`/tmp/db-replay-effect-stage-results-r20-1201-root/`; normalized pins and verdicts
are `/tmp/db-replay-effect-stage-r20-normalized-native-1201.json`, with exact
per-state reach in `/tmp/db-replay-effect-stage-r20-reach-1201.json`.

R20 then stopped at two scoped ESLint unnecessary-optional-chain diagnostics
in the dependency comparison. No proper types, real React, full receiving
gates or production candidate ran. The repair types potentially incomplete
driver observations as `Partial<Cut>` and explicitly rejects missing batches,
so setup/commit-failure observations still reach the shared native comparison.
The revised module pin is
`eaeea0f3d550df21b3512dc69dcd0b81438aad540cb64e0ba0e5526d0f373d4e`.
R22 must repeat all prospective gates and native controls on that module,
the startup-retirement failure-fidelity repair, and the two new joined
settlement receivers before the isolated buffer-removal candidate can run.
These partial results grant no final changed-function closure or candidate
readiness credit.

For this new reentry judgment, ORC-001/002 use the explicit no-resend contract
and authored sorted arrays, independent of production indexes and sent-key
helpers. ORC-003 keeps contract, model, grammar, native receiver and return-cut
comparison beside one another. ORC-004/013 reconstruct first/later overlap;
removing the latter admits the demonstrated current-key-only wrong repair.
Last/empty controls retain exact unaffected rows; three through five rows bound
the grammar and keep the second candidate legal. ORC-005/006 use real indexed
selection, raw occurrence lists, a completed nested-call witness, and the two
native wrong designs above. ORC-007 preserves identical 24-history fixed/random
campaigns and has the checked direct replay. ORC-008 adds no stateful reference
machine: each permitted trace is a plain recomputation. ORC-009 uses the glossary
terms; the armed/entered/finished frame is production-driver premise control,
not a model of production ownership. ORC-010 records unexpected request errors
as observations and releases the literal-true adapter in `finally`; simultaneous
cleanup failure is outside this controlled receiver. ORC-011 has no additional
shared semantic helper: ordinary and ordered nested paths are both compared
against the array account. It supplies no arbitrary-provider equivalence claim.
ORC-012 is this pinned versioned record. ORC-014 is limited to core synchronous
literal-true acquisition and makes no external-provider or framework handoff.
ORC-015 declares all 32 states, retains each construction's obligation and
calibrates missing nested reach in every cell; normal fixed/random counts are
five per construction. ORC-016 registers only through `oracleProperty` and puts
fixed regressions and calibrations through the same judgment.

### Effect ready notification during retirement: authored receiver (December 1)

The existing cleanup owner registers
`collection-cleanup.effect-ready-retirement`, defined in
`packages/db/tests/effect-ready-retirement-oracle.ts`. Final authored definition
SHA-256 is
`8865560195b1598b50f591b4883c33f3143518797356f35ba93c0ead2176279b`.
Its source context is Effect SHA-256
`96f1e8ea39c996283c14b0325e9c6cd194b9963311be193247b6b02fc0c12e2c`
and subscription SHA-256
`4ed296a1ebbb2a397045bfdea6dc019cf3b52768a0629fb65a3cd3a52b691d2a`.
This entry records authored work only: baseline, measured reach, M202 mutation,
lint/types and direct replay remain unexecuted here.

The accepted cleanup/Effect-disposal law ends a consumer's processing lifetime
before releasing its sources. Its queued callback cannot schedule a dependency
that teardown has already closed. The receiver constructs an ordered on-demand
root A, LEFT-joined filtered source B, and an inline include over a real
live-query Collection P. It establishes the Effect and holds B's truncate
replay. An independent Collection's real change publication calls public
Effect disposal. A's unload callback closes P with public
`cleanup({ dependents: true })` and calls public `B.reload()`; B's subscription
can synchronously announce ready before its own unsubscription runs.

Widths 1/2 cross two release orders: P closes before B announces ready, and B
announces ready while P remains active before P closes. The second is a causal
control, with the same accepted teardown result. A passive wrapper delegates
the real `B.subscribeChanges` call and records its actual ready delivery,
public Effect disposal and P's public status. No subscription callback is
invoked manually. B's disposal-time sync run writes no rows, so an ordinary
row callback cannot accidentally supply the challenged scheduling path.
The small independent model predicts fulfilled disposal/cleanup/reload, zero
remaining source ownership, no new source error and no queued host failure.
It prescribes no observer or graph-work count.

Each of four states has five fresh randomized builders with per-history
WeakMap obligations. Both fixed seed 2326 and random campaigns retain the
20-run budget. Missing-state and wrong-host-result controls use the shared
comparison. `captureMicrotaskErrors` supplies the controlled queue boundary:
it executes the real queued callback and records its thrown value. Process
error reporters stay installed. The trace retains the exact thrown values
and the comparison's name/message projection. This is not a real-browser or
framework receiving claim. `withHistoryCleanup` restores the host observer,
resolves held work and independently attempts observer/subscription/Effect
and public provider cleanup; primary and secondary fixture errors remain
distinct. Setup errors and timeouts earn no native kill credit.

The prepared native helper first runs the unchanged whole property, then
changes only the joined-ready listener's `if (!this.disposed)` to `if (true)`
(M202), restoring production in `finally`. It requires a native
`ready retirement` violation and records calibration and runtime failures
separately. The hypothesized wrong result is invariant 149 when the retired
listener asks the already-closed P builder to schedule within the publication
context. That hypothesis has no execution credit yet. No production change,
law revision, mutant allowance or complete changed-function closure follows
from this authored receiver.


### R22 receiving-gate stop and R24 prospective snapshot

R22 stopped at the first scoped ESLint gate: the joined-settlement comparison
used an unnecessary optional method access on an array (`actual?.map?.`). No
types, core campaigns, real React receiver, native controls or candidate ran
in R22. The driver can record an admission-failure object instead of its normal
array observation, so merely assuming every value is an array would lose
failure fidelity. The repair validates `Array.isArray(observation)` first and
passes an invalid or missing observation to the same rejecting comparison as
`undefined`. Normal arrays use `actual?.map` with no optional method access.
No expectation, history dimension or budget changed. The module pin is now
`eff050de1d01d46bb53f41ef5bf7fb7f0df462d89de524ab196c9ccdb6091a20`.

R24 freezes that module with the dependency comparison fix, the startup-unwind
receiver, startup-retirement failure fidelity and the new ready-retirement
receiver. Its first stage runs scoped ESLint and the proper DB test TypeScript
program only. A separate full stage requires that exact snapshot's successful
fast-stage receipt before the prospective real React/core/native controls;
only those complete before-gates permit the isolated bufferless candidate.
The snapshot is authored and dispatched for checking, with no R24 result or
production-adoption claim recorded here.

### Middle-source status during startup unwind: authored extension (December 1)

The existing `collection-cleanup.effect-startup-unwind` definition is extended
at SHA-256
`17b54774ee0760ac5971b564026713fea0324db8edc597870bbbd20e74e2b340`.
The prior three modes and their 30-run fixed/random budget remain. Two new
five-builder states place an already-admitted eager middle source between the
literal-true root acquisition and the final throwing source. During failed
construction's root release, the target calls public middle-source reload;
that source's second sync invocation throws a separate generated error. The
adjacent three-source control omits the reload. Actual middle ownership during
release, the second sync failure, and its public reload-error identity enforce
the new receiving premise.

The independent retirement law is unchanged: the last source's creation error
stays primary, every acquired owner releases, and the retired Effect reports
no new source error. The explicit middle reload receives its own error; the
model does not erase or replace it with the creation error. Admission-time
source-error delivery remains separately recorded and outside this partial
judgment. The target distinguishes the status handler's disposed guard (M265),
whose outer callback can still see the public disposal flag unset during the
runner's direct failed-construction cleanup. No private crash callback is
fabricated. Teardown now uses independent public cascade-cleanup callbacks
through `withHistoryCleanup`, retaining primary and secondary diagnostics.

The prepared whole-property helper retains the exact M146 cleanup-guard
control and adds only M265's status-guard-false control, with native
`startup unwind settled` classification and calibration/runtime failures
separate. Baseline, new-state reach, both native controls, lint/types and
replay remain pending for this definition. Earlier M146 evidence belongs to
the earlier definition and is not claimed as a rerun of this extension. The
already-frozen R24 snapshot is unchanged. No production edit, law revision,
gap allowance or final changed-function closure is recorded here.


### Superseded replay after native predecessor readiness, December 1

The `ordered-work.superseded-source-replay` grammar now also starts B from
A's actual subscription `status:ready` event. The callback starts a public
source truncate or reload synchronously, after A resolved its completion but
before A's queued Effect follower runs. A native observer registered after
that production follower supplies an explicit later cut while B's distinct
completion remains pending. The test supplies no Promise replacement and
uses no private Effect runner observation.

The accepted replay law and complete-window model remain unchanged. A
successor replaces either a pending attempt or an already-ready predecessor;
a stale predecessor cannot govern B's ordered continuation. Both schedules
exercise Collection and Effect receivers, indexed/unindexed roots, held or
immediate joined demand, truncate/reload, and early/late initial eligibility.
All 32 existing state names and their five constructors remain. Another 32
states declare native-ready reentry, also with five fresh randomized
constructors each. The existing runs:20, fixed campaign seed 2326, and random
campaign remain. WeakMap generated-output reach and every missing-state
control extend to the additional states.

Ready-reentry histories require actual predecessor readiness, a distinct
held successor completion, A's fulfilled verdict, and the post-follower native
cut. B's eventual real fulfillment is recorded independently. Late-eligibility
reach requires an establishing B response to contain the modeled window;
A's earlier rows cannot supply that receiving premise. Complete rows and
publications are compared before the receiving checks. The provider then
applies a valid order change and the shared independent array model predicts
its next complete window. A bounded authoritative prefix, rather than a
full-source fallback or no repair, must serve that next use.

The held interval retains A's source demand shapes and every acquisition B
starts before its adapter gate is released. The query and source facts do not
change in that interval. B may reacquire retained demand, while an old A
callback cannot start an additional root repair or refill. The comparison uses
multiset containment in the recorded retained demands; it imposes no constant
request count. An extra-work corruption control feeds more retained-shaped
acquisitions than those demands can account for into the same comparison.
This supplements public held/settled and next-use comparisons, because a
mutated stale guard can damage B transiently and later run B's callback too.
For a reload successor, the held source rows must equal the actual rows just
before reload; this is the existing public reload-retention relation.

Frozen owner SHA-256:
`1c82bc839aa32a31ecfd0ee244e98bbd71a482268ba94091ab248e8d9e42deb8`.
Frozen driver SHA-256:
`7729c755b5fa72c84763306cc2035889a9d9b834ff51161ab67a98473d5c209b`.
The root-dispatch native helper is
`/tmp/db-replay-effect-stale-success-native-proof-1201.py`, SHA-256
`c8f3555e30c5123daa23ebe5dc2b79d964921ba7548a1a267c7e63f5340d362d`.
It runs the unchanged property first, then the exact stale-success guard
controls M240 (`if (false) return`) and M241 (OR to AND). Only intended native
public/work comparison failures in ordinary FAIL blocks earn kill credit.
Calibration failures, setup/runtime failures and timeout remain separate.
The helper restores Effect production in finally.

This is authored enforcement work, not a product-law change or execution
receipt. Baseline, per-state fixed/random reach, exact native controls, checked
replay, and scoped lint/types remain pending. Formatting, helper syntax and
diff whitespace checks passed locally; no heavy local or remote job ran from
the authoring agent. The two raw resource/first-admission measurement modules
were not changed. ORC-001/002/003/008/009/010/014/016 retain the existing
property's authority, independent model, literate structure, vocabulary,
cleanup and controlled receiving limits. ORC-004 adds the ready-event ordering
axis and its held-predecessor ablation. ORC-005/006/007/013/015 now have the
explicit native cut, work control and generated states above, with actual
execution pending. No new shared semantic-fault hypothesis triggers ORC-011;
ORC-012 execution evidence remains open.

### Core persistence receiving enforcement, stable R4/R5, December 1

This entry records the completed receiving repair before the later callback
authority extension. It grants no allowance and changes no product law.

**Law and authority.** The existing session model judges per-object hydration
authority (D5), unknown stored writes (D15), local metadata keeps versus durable
writes (D18), and held seeds across on-demand resets (D19/D20). The existing
optimistic-history model judges completed rows held behind deferred durable
transactions. `core-persistence-receiving-oracle.test.ts` supplies additional
receiving registrations for those models and checks. Its test-only core alias
and module-identity assertion prevent a package build from bypassing a mutation
of the current core source. SQLite uses real `node:sqlite` and coordinator
messages; Web Locks are native where available, with the existing test-only
exclusive locks on Node 22. No OPFS or Electron claim follows.

The optimistic extraction preserves the original production-path and primitive
history code byte for byte (7,995 characters), the original two fixed histories
in order, model, grammar, 40-run budget, seed 22012, and timeout. One additional
legal fixed history supplies the seven unchanged publication corruptions with
explicit premises. It runs through the same model, driver and check, with no
separate expected result. Generated construction obligations survive resolution
through history identities; missing-state controls judge those obligations
after the shared production comparison.

**Reach and GREEN.** Stable R4 ran
`vitest run tests/core-persistence-receiving-oracle.test.ts --coverage.enabled=false --typecheck.enabled=false --maxWorkers=1`
in `packages/db`: 95 passed. Scoped ESLint and the full core test and persistence
TypeScript projects exited zero. Its baseline log SHA-256 is
`d61ef612fecf0a4f6c3c929feb01e9adbddb4e9759f2fc18607537e718b65c60`.
Generated reach, excluding literal fixed regressions, was:

| Property and declared state | Fixed campaign | Random campaign |
| --- | ---: | ---: |
| optimistic history: `deferred-hold` | 17 | 13 |
| optimistic history: `abort-release` | 8 | 6 |
| persisted metadata: full reload over a held seed | 49 | 40 |
| persisted metadata: reset over a held seed | 54 | 53 |
| SQLite metadata: inner commit, on each of three paths | 60 | 60 |
| SQLite metadata: named row notice, on each path | 26 | 22 |
| SQLite metadata: full reload notice, on each path | 34 | 38 |
| SQLite metadata: completed kept bare-seed reload, on each path | 7 | 5 |
| SQLite metadata: completed kept non-bare-seed reload, on each path | 8 | 10 |

The SQLite paths are partial, full and on-demand. The original optimistic and
SQLite campaigns retain their original constructed builders and 40-run budgets.
The new persisted reload/reset property has five fresh-array builders per state
and 150 generated histories per campaign. Primary comparisons run before the
added receiving-reach guards; missing-reach calibrations are bound to their
constructions.

**RED and mutants.** Stable R5 selected each captured failure directly with
`TANSTACK_DB_ORACLE_PROPERTY`, `TANSTACK_DB_ORACLE_SEED`,
`TANSTACK_DB_ORACLE_PATH` and `TANSTACK_DB_ORACLE_UNIT`, then ran the same
selection with clean production. Every pair produced one failed test with a
named `OracleViolation`, followed by one passing test. Exact formal mutation
edits and whole mutant hashes were independently reconstructed from state
source SHA-256
`58c0b95ccf2ace0210e741938cfe59d4607314f2d1b032247dfdbdab3d62394e`.
Both logs of every pair were independently checked against their recorded
SHA-256 values. Property suffixes below have prefix `core-persistence.`.

| Exact state mutation | Property suffix | Seed / path | Random campaign unit | Native checkpoint and law |
| --- | --- | --- | --- | --- |
| M618, private-reload authority guard forced true | metadata-persisted | `2220020` / `3:1:0:0:2:2:2:2:2:2:2:2:2:2:2:2:2:2` | full reload over a held seed/2 | `run`: source reads its row metadata |
| Same M618 | metadata-sqlite | `527962096` / `0:0:0:0:0` | named notice | `run`: source reads its row metadata |
| M624, kept-key deletion guard forced true | metadata-persisted | `2220020` / `1:2:2:3:3:3:1:2:2:2:2:2:2:2` | full reload over a held seed/0 | `run`: source reads its row metadata |
| M627, kept-key membership replaced by undefined | metadata-persisted | `2220020` / `1:2:2:3:3:3:1:2:2:2:2:2:2:2` | full reload over a held seed/0 | `run`: source reads its row metadata |
| M673, deferred-key held-row guard forced true | optimistic-history | `22012` / `4:0:2:0:1:5:5:5:5:2:2:2:2:2` | a hold across a drain | `step 6 (settle)`: `settled-rows` |

Each full unit is `random seed: ` plus the unit above. These are five receiving
proofs for four AST sites. The R4 test-source pins are:

| File | SHA-256 |
| --- | --- |
| core persistence receiving registration | `6f22d9d7279cb94eae6bbc89928e6ed6bfa1dd11c9c3eabb81e4bee73968be40` |
| persisted optimistic campaign definition | `bbedc58b0c11c163e67be351cebdc4981a0c04e6daa91fa36734b7e473c5be90` |
| original persisted optimistic registration | `756ca18c7bf2ddbd4c5ec0294790f78dd9dc580e3febd1d8fb213d2bf699d11f` |
| shared metadata campaign definition | `25c761779cf48ecd00f2f20b51b3b800a4aea6aa5f4a082944f0600462e4ba72` |
| core Vite test configuration | `f5dc61e13dff8a26ea306c04fecb6b39b09876bda4234f167e806f4a7c370ef1` |

**Limits.** Raw artifacts are retained under
`/tmp/db-replay-persisted-stable-r4-results-1201` and
`/tmp/db-replay-persisted-stable-r5-replays-results-1201`; independent normalized
records are `/tmp/db-replay-persisted-stable-r5-verified-normalized-1201.jsonl`.
The result belongs to the exact source and test pins above. It does not prove a
later oracle snapshot, a final combined head, or the full changed-function
census. The separately found hydration-inside-reload-callback defect remains
open; neither this GREEN run nor these four mutation kills close it.


### Initial Effect reload before demand activation, December 1

R27's measurement-only receiver independently confirms a missing legal
boundary in the source-health Effect initial-gate oracle. A public
`loadingSubset:change(start)` listener runs after adapter return and before
subscription demand activation. A reload there succeeds and removes the sole
starting acquisition. The source starts run 2, the old run-1 request aborts,
and the Effect receives two health notices despite no current request or data.
All four finite/full-source by skipInitial profiles show this behavior.
Eight ordinary and rejected-inside-adapter controls retain a pending current
request and emit no pre-coverage health notice. A later source write reaches
even skipInitial=true in the broken loading-event profiles.

The measured Effect source is
`96f1e8ea39c996283c14b0325e9c6cd194b9963311be193247b6b02fc0c12e2c`,
subscription source
`4ed296a1ebbb2a397045bfdea6dc019cf3b52768a0629fb65a3cd3a52b691d2a`,
and sync source
`76abbf8e351fb6ec98276fa5e5753481868852aee125c56d41cfe1dbee538b17`.
The receiving module is
`45abca7a4998b373b7db5784783e7453c0f1d7a1827f8b6ebe5e84b970e93667`.
Raw results are under
`/tmp/db-replay-effect-first-load-reload-results-r27-1201/`.
This is measured public evidence, not an oracle RED: its temporary test made
no normative assertion. No production repair is credited here.

The existing `source-health.effect-initial-gate` property now delegates new
profiles to
`packages/db/tests/source-health-effect-reload-gate-oracle.ts`.
Its model derives readiness from the applied and fulfilled current demand,
independently of Collection status, source rows or loader bookkeeping. The
old 40 states, their constructors, all prior completion/fault/ordering modes,
runs:40, fixed seed 2326 and random campaign remain. Another 24 states cross
finite/full-source acquisition, both skipInitial values, ordinary/adapter/
public-loading boundaries and held/fulfilled current coverage. Each has five
fresh randomized constructors. First IDs, tags and window widths vary.

The first real request's order/limit/cursor receipt establishes the claimed
finite or full-source path. The successor may use broader authoritative
recovery after cancellation; its shape is not prescribed. Native current-run
requests, old signal cancellation, passive settlement, actual reload outcome
and the source sync-run count establish receiving premises. DOMException may
come from jsdom's realm, so `instanceof Error` does not classify retirement.
The recorder keeps the original rejection and its observed name; actual
signal.aborted plus settled outcome establish the old acquisition's end.

The authority review distinguished two rival predictions. Ordinary initial
Effect work can deliver progressive rows to a non-skip receiver. A reload's
authoritative replacement instead keeps every partial source write private
until current coverage succeeds, under publication law 9. Thus legal
loading-event reload profiles expect no initial or still-held later callback,
even without skipInitial. Ordinary and adapter-rejected normal profiles keep
their progressive callback timing. After current applied settlement, a normal
Effect delivers its authored initial rows, skipInitial suppresses them, both
receive health pulses, and both receive the next update. These expectations
come from laws 9, 10 and 16, not the broken R27 output.

The frozen companion SHA-256 is
`21be6f054e0e9f1f8d5afceec9a0cb096a1d68b7071d1e3e8ab8824f781184a9`;
the source-health owner SHA-256 is
`55ab5447827dad4912d7640fa812a43ab26b9adccbac0b18ac851c860ba22965`.
The root-dispatch helper
`/tmp/db-replay-effect-initial-reload-oracle-proof-1201.py`, SHA-256
`5ce040d4b127b2cfcb0d65c0cc8aef29c80331d74e3b838a87fc461437d749ef`,
can run the complete owner or a temporary stable-checkout registration that
imports the exact companion law judgment. It changes no production. It
separates native initial-readiness/callback comparisons from calibration and
setup failures. Source-96 owner RED and stable main-8b9 test-only receiving
RED are pending before any production edit; GREEN, original-defect native
rejection after repair, checked replay, reach totals and lint/types remain
pending too. A direct observer measurement or a calibration clean-run refusal
receives no substitute credit.

The new grammar reconstructs the four measured loading-event profiles and
adds the adjacent guarded-adapter and no-reload controls. Held versus
fulfilled coverage distinguishes false early readiness from a permanently
closed gate. Five missing-state controls and five wrong-precoverage-health
controls per state bind to the same model, driver and comparison. Actual
reach additionally checks the first acquisition path and current native
coverage; it cannot count a profile label as a receiving path.

The independent model has no production queue, acquisition classifier, replay
attempt or loader state. It compares cumulative callback values, health-pulse
counts and source lifecycle facts at the named cuts. It does not claim event
kind, previousValue, batch partition, exact task count, a framework mount or
a real provider. Constructor/lifetime errors precede intended gate checks;
they are not credited as the reported false-readiness defect. Shared
withHistoryCleanup retains primary/secondary diagnostics and ends source
work. The directly imported companion defines only oracle machinery; the
existing registration remains the owner. These facts cover ORC-001 through
010, 013 through 016 for the authored instrument, with execution obligations
still pending. No new shared-model-fault hypothesis triggers ORC-011.
ORC-012 closure evidence remains open until the native runs are recorded.

### Ready-successor retained-demand receipt correction after R28

R28 ran the expanded stale-success owner before either native control. The
clean baseline failed: 82 native comparisons and 80 calibration clean-run
refusals, all at the new retained-work check in Collection/immediate-join
profiles. No mutation ran and none earns kill credit. Public rows,
publications, successor settlement and next-use checks passed, including
all Effect profiles. The frozen inputs were owner `1c82bc83`, driver
`7729c755`, Effect `96f1e8ea`; raw results are under
`/tmp/db-replay-effect-enforcement-results-r28-1201/`.

Source review locates a fixture observation gap. A Collection's
truncateReplayPublication.succeed callback settles its loader and schedules
a graph pass before subscription `status:ready` emits. A's owed refill can
therefore already be a live logical demand when the ready listener starts B.
The old receipt counted only requests issued while A's adapter gate stayed
held, so it omitted that legitimate newly retained demand. The work law does
not forbid this continuation and the comparison must include it.

The driver now records every actual root acquisition and snapshots all
unaborted leases at the exact ready-event handoff, before B's truncate or
reload aborts and replaces them. The same strict multiset-containment check
uses that actual retained inventory; no receiver is excluded and no numeric
budget or public expectation changes. A mismatch now reports the actual
unaccounted request shapes. New frozen owner SHA-256 is
`5bbd9189a6dbc36b5ee1155a832635aea5c9373cc21bac56a6a317f8544f454e`;
driver SHA-256 is
`425d53ebbc0c45c6ac3f870d8559be2693fe4be06dafa1c18289fb18673f43b9`.
The native helper remains `c8f3555e`. Corrected clean baseline and exact
M240/M241 controls remain pending. The initial-gate companion and owner
stayed frozen at `21be6f05` and `55ab5447` during this correction.

### Native Effect initial-demand reload RED and cleanup controls (December 1)

The corrected `source-health.effect-initial-gate` companion records serializable
error diagnostics and every signed value fact. An update and an exit/enter pair
can denote the same transition; extra balancing callbacks remain observable.
A fixed source id keeps diagnostic text deterministic. The mapped history
arbitrary has an unmapper, and every constructed id stays in its declared range.
Public cleanup with dependents at the same loading notification is a causal
control: it ends the Effect and owes no replacement. Cleanup after fulfillment
is outside this first-loading cut, so that invalid combination is not generated.
The existing 40 states and run budget 40 remain. The companion adds 28 states:
the original 24 reload profiles and four cleanup controls, with five fresh
builders each and missing-state calibrations.

R41 ran before the production repair on both source Effect `96f1e8ea` and actual
main Effect `6f33bd38`, with companion `2c1e0d4c` and owner `235ebd19`.
Each run reported 82 native violations at `Effect initial readiness`, zero
setup, runtime or determinism failures, and 92 bound calibration refusals whose
unchanged trace was already RED. Ordinary acquisition, rejected adapter-entry
reload and real cleanup controls passed. Logs and exact input pins are under
`/tmp/db-replay-effect-initial-gate-results-r41-1201/`. The authority is
ARCHITECTURE laws 9, 10, 14 and 16: reload retains logical demand; settled current
coverage opens initial readiness; cleanup ends the reader. This is controlled
native receiving evidence, with no real-provider claim.

The repair changes `CollectionSubscription.handleCollectionCleanup` and
`startSubsetDemand`: reload retains a starting logical demand for its replay,
and an old adapter return cannot activate the replacement's acquisition record.
Actual cleanup still cancels starting admission. The property explicitly owns
both producer functions alongside Effect startup. R43 candidate GREEN, the
original-defect native control and exact candidate reach are pending; this
record makes no closure claim or gap allowance.

### Stale Effect completion controls after receiving corrections (December 1)

R34 exposed one further recorder gap after the retained-demand inventory repair:
an aborted refill transport can remain pending while its replay already supplied
the complete result. That transport is not a live request and cannot hold
publication. The driver now records pending refill signals, judges only
unaborted requests at the held-refill cut, and retains the separate pending
transport count for the deliberate obsolete-transport observation.

R40's unchanged complete property passed with Effect `96f1e8ea`, owner
`5bbd9189` and driver `9bc32eb9`. The exact M240 guard-false and M241 OR-to-AND
controls each produced 82 native Effect violations at the existing comparison
`complete window reads at most one current prefix and tie`, with zero setup or
runtime failures. Calibration failures are not counted. The dispatch helper
omitted this work-law checkpoint from its intended-cut list and incorrectly
labeled those results unjudged; the raw OracleViolation failures establish
native kills. The normalized receipt is
`/tmp/db-replay-effect-stale-r40-native-normalized-1201.json`, and raw logs are
under `/tmp/db-replay-effect-enforcement-results-r40-1201/`. This closes those
two sampled mutant gaps; it grants no general resource-ownership policy or
whole-function closure.

### Receiving correction for complete successor replay work (December 1)

R45 ran the transferred successor oracle on actual main Effect `9a8007e0`.
Its fixed constructions and cold-runtime owner passed, but the random campaign
found a Collection counterexample at seed `2086675438`, path `4:0:0:0:0:1`,
unit `random seed: generated`: a complete truncate successor starts at its
predecessor's ready event. Both completed replays can legitimately need one
prefix and tie. The old global counter predicted at most one pair across both
replays, so it falsely rejected legal work under the existing architecture.
This invalidates unconditional R40 closure credit until the corrected native
controls run. A mutant's RED exit does not repair that receiving-premise gap.

The recorder now snapshots the public prefix and request count at the actual
ready-event handoff. The shared comparison first judges that public prefix
against the independent model: either the last complete original result, or
A's completed replacement with its single publication. B must retain that same
prefix while held. Each replay separately owes at most its own current prefix
and tie; request scope remains strict. These are the existing publication and
ordered-work laws, not new authority inferred from a production trace.

The grammar preserves all 64 earlier states and the 20-run budget. It adds 64
complete-answer states, each with five fresh constructors, and retains R45's
shrunk history as a fixed regression through the shared model, production
driver and comparison. The new owner is `1d41fbf5`, the driver is `7d2b38c9`.
R48's corrected clean replay, complete campaigns and exact M240/M241 controls
are pending. Resource control M236 remains unjudged; no policy or allowance
has been supplied.

### Approved replay completion observation law (December 1)

Decision `replay-completion-observation-idempotence-2026-12-01`: the maintainer
answered **“Record and enforce this law”** to the proposed rule that another
announcement of the same pending replay completion cannot add a lasting
observer for an unchanged purpose. Different purposes and completions remain
permitted. ARCHITECTURE law 13 now records that operational promise. This is a
new approved law, not an allowance for an anchored gap.

The independent resource judgment will measure the existing fixed purposes'
first quiet pending-completion observation as capacity C. Later duplicate
announcements may release observations but cannot increase them. The model
will not prescribe two observers, a ratio, or a warmup. A genuine independent
purpose added before that anchor must remain accepted, and a repeated extra
native observer must fail the same comparison. Native receiving premises must
show the same completion, consumer purposes, sync run, immutable exact request
multiset and public output. A distinct completion establishes its own anchor.
Settlement and disposal are separate receiving cuts.

All R26 artifacts remain unjudged historical measurements. Its original
`every(some)` request comparison is insufficient for multiset preservation and
will be replaced with a consuming comparison before new oracle credit. The
approved oracle and exact M236 native RED are pending; existing production
already implements the identity guard and receives no behavior edit for this
law.


### Verified Effect completion observations and initial reload (December 1)

The approved `effect.replay-observation-idempotence` property is now executed.
Its owner is `packages/db/tests/query/effect-replay-observation-oracle.test.ts`
(SHA-256 `eb63b72895de91e522780d824a7cdd3af0089256d395fa71ab1fdd50c77cb1b5`),
and its native receiver is `effect-replay-resource-receiver.ts`
(`1455906014f392cfe486507addc18be2b3aa2058d13d8e3623f97ffbd159f647`).
The law is the maintainer-approved observation-idempotence addition to
ARCHITECTURE law 13, decision
`replay-completion-observation-idempotence-2026-12-01`. Existing production
already enforces it; no production change was needed.

- **Reach:** eight states cross an established extra purpose, one/two sequential
  completion identities, and settlement/disposal. Five fresh constructions per
  state and the 20-run budget run in fixed-seed and random campaigns. Each state
  was observed 26–29 times in each complete campaign. The receiving comparison
  checks exact immutable request multisets, actual native identities, retired
  cancellation, current demand, quiet inputs, unchanged public rows/events and
  initial readiness before judging observer growth.
- **GREEN:** R59 ran `vitest run
  tests/query/effect-replay-observation-oracle.test.ts --config
  .effect-audit-census.vite.config.ts --maxWorkers=1 --coverage.enabled=false
  --typecheck.enabled=false` against actual main Effect `9a8007e0` and passed all
  287 tests. ESLint and scoped TypeScript passed. The earlier R57 registration
  failure was a fixed tag outside its generator's length bound; it supplied no
  test or mutation credit.
- **RED / mutant:** R60 replaced exactly `if (replay === replayCompletion)
  return` with `if (false) return`. The unchanged property reported 83 native
  violations at `same completion observer retention`, with zero receiving,
  setup, runtime or determinism failures. The 160 calibration refusals are
  excluded from native credit. JSON reporters omit nested causes for generated
  failures; classification uses each raw Vitest failure block's native
  `OracleViolation`, retaining the JSON and raw logs.
- **Checked replay:** R62 reran seed `2326`, path `0:0:0`, unit `random seed:
  standard established purposes, 1 completion identities, settle/0`: one clean
  pass and one native mutant failure. Production source was restored.
- **Controls and limits:** a real independent observer installed before C
  consumes the completion verdict exactly once. Raw observations accepted
  C=2 without that purpose and C=3 with it, independently in both completion
  phases; both settlement and disposal drained pending direct children to zero.
  Neither number is part of the model. A repeated extra native observer fails
  the same comparison. This is controlled Node native-Promise resource evidence,
  with no heap-byte, timing, browser, framework or network-provider claim.

The normalized proof is
`/tmp/db-replay-effect-resource-approved-native-proof-1201.json`; raw artifacts
are under `/tmp/db-replay-effect-resource-law-results-r59-1201/`,
`/tmp/db-replay-effect-resource-native-results-r60-1201/`, and
`/tmp/db-replay-effect-resource-final-results-r62-1201/`. All R26 measurements
remain unjudged historical evidence. R61's auxiliary direct-probe include-path
failure supplied no mutation credit; its clean/mutant replay was independently
repeated successfully in R62.

The initial-demand reload repair also has completed native evidence. R43 passed
1,609 source-health owner tests in the original workspace and 745 companion
tests against actual main. All 28 added states reached at least 25 histories
per fixed/random campaign while preserving the prior 40 states and budget 40.
R44's original-defect producer control produced 82 native violations at
`Effect initial readiness`, with zero setup/runtime/other failures; actual React
receiving passed 161 tests. R46 retained a shared fixed regression and checked
seed `2326`, path `0:1:1`: the repaired source passed and the original-defect
control failed once at the native gate. The static catalog failure in the old
R44 source overlay came from an obsolete `auto-index.ts` left beside the
replacement: it is a snapshot-assembly error, not a behavioral pass or kill.
The coherent snapshot explicitly deletes that obsolete file.

R49 supersedes R40's quarantined stale-success claim after the complete replay
work correction. Owner `1d41fbf5`, driver `7d2b38c9` and actual main Effect
`9a8007e0` pass the full 128-state fixed/random baseline, each state with at
least 25 histories per campaign. The retained R45 seed/path also passes.
Exact M240 guard-false and M241 OR-to-AND controls each produce 162 native
violations at `held successor starts no unrequested root work`. Every failing
history's receiver is actually `effect`; there are zero setup/runtime/other
failures. The normalized proof is
`/tmp/db-replay-effect-r49-native-normalized-1201.json`, with raw R49 artifacts
retained. These sampled kills do not claim whole-function census closure.

### Current-source functional conservation receiving run (December 7)

This entry records the completed BEFORE run on the unchanged production
snapshot. It does not claim a compiler repair or cluster closure. The source
manifest is SHA-256
`bfd52ba69b28380a5b2f34ec350e3e1792c5f7eca08da84e15dfa175dccd4d63`;
its archive is
`22965e6462662c6a0c407e229fae5d7441c95f516a0968d52ab31d070e1e737e`.
The compiler inputs are `index.ts` (`83570d15`), `group-by.ts` (`7ef32f1f`)
and `joins.ts` (`b7f1e619`). The 13 reviewed oracle and registration files were
adopted after this run; no production edit accompanied that adoption.

**Law.** Existing architecture Identity, Route-context transport, weighted
relations and normative laws 2 and 9 require exact current callback values and
conserved signed contributions. A captured published Collection creates no
hidden child dependency. Partial retirement may preserve a survivor or balance
an exact old removal with a current insertion. No callback allocation count,
global function lifetime policy or new product law is assumed. Effect
`previousValue` and exit values must describe the value actually delivered.

**Reach and receiving paths.** The functional owner executed all 15 properties
through the exported compiler, actual public Collections and actual Effects.
Both fixed-seed and random campaigns ran with unchanged budgets. Failed
campaigns do not establish complete declared-state minima. Shrinking can move
from a named construction to another legal cell, so a unit name alone does not
establish a particular mode or source placement. Additional fixed receiving
witnesses are being added to preserve those coordinates; they will not count
as generated reach.

**RED.** The complete command was:

```sh
pnpm --filter @tanstack/db exec vitest run \
  tests/query/includes-functional-projection-oracle.test.ts \
  --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false \
  --reporter=default --reporter=json
```

Builds for IVM, DB, Query DB and persistence core passed. Scoped lint, full DB
types and all 38 ordinary shared-check controls passed before that command.
The final metadata run passed 125/125 checks. The final source guard reported
no changed inputs, and all processes owned by the run finished and released.
The original five functional properties passed all 266 tests.

The expanded owner reported 3,076 tests: 1,847 passed and 1,229 failed.
Those failures comprise 1,048 native non-calibration `OracleViolation` records,
134 failed clean calibration prerequisites and 47 recorder determinism
failures. These totals are neither independent bug counts nor mutation kills.
The native records distinguish these observations:

| Boundary | Violated observation |
| --- | --- |
| Typed ancestor replacement | A Date replacement leaves the immutable first function/value 1 public where current value 2 is owed. Source application/delivery and ready/healthy operation guards passed before the row comparison. |
| Joined union replacement | A live capture leaves `+old1, -never2, +new3`, or an exact Date leaf remains stale, instead of the current joined result. |
| Grouped QueryRef partial retirement | The output retracts function 1 and inserts function 2 although only function 0 was previously contributed. |
| Published facade restoration | Restoring a valid parent crashes with incongruent contributors instead of publishing the current facade count. |
| Weighted partial retirement | The output retracts count 2 although the retained supporting output was count 1. |
| Predicate partial retirement | The output retracts an id that the initially rejecting predicate never contributed. |
| Actual Effect weighted/grouped output | The batch callback retires a record or function different from its prior delivered value. |
| Actual Effect predicate output | A later full retirement emits no exit and leaves positive output although current support is empty. |

For the typed nested-FROM witness, the printed checked-replay coordinates are
seed `131`, path `0:0`, property
`includes-functional-projection.ancestor-input-identity`, unit
`random seed: Date reference/nested FROM QueryRef/0`. A separate fixed
Date/FROM witness reaches the same current-value law. The returned failure
records do not contain the complete callback-input trace or later graph cause;
this entry makes no A/B/no-callback or later-crash root-cause claim.

**GREEN and mutant.** Pending. Failed clean calibration prerequisites execute
no qualified corruption comparison. Native runtime congruence errors at valid
restoration cuts are product failures, not setup errors or assertion kills.

**Limits and next gate.** Forty-seven Effect determinism failures differ in
opaque runtime event keys. They are recorder failures and receive no product
credit. A bijective observation repair must preserve key distinctions and
event continuity before those receiving runs can be qualified. The raw joined
union owner also needs its actual Effect receiving path before a broad compiler
repair. Per-mode and per-placement fixed witnesses will distinguish outcomes
that shrinking currently reports under another cell. Models, generated
histories, declared states and run budgets remain in force. Production repairs,
full generated reach, checked replays, mutation rejection and the final
changed-function audit remain required.

### Qualified receiving and recorder successor (December 7, R6)

R6 completes the instrumentation work recorded above against the same 324
production source files. Its source manifest is
`f97f18c1fde73b2490b9e34e0e500b8e080c0c3b9ff70de2a15a6ec4513a23b3`
and archive is
`7aa3492a1eb815cf4c3139c3516265b15428e3372147b480c7b36e44a2f783ff`.
The reviewed changes preserve every prior model, generated state and budget.
They add fixed receiving coordinates, bijective opaque-key observations and
an actual Effect joined-union receiver sharing the raw model and judgment.
The key abstraction preserves unequal keys, repeated keys and event continuity;
it does not replace incorrect previousValue or exit payloads with remembered rows.

The first two attempts stopped at test-only lint and TypeScript prerequisites.
Neither executed an oracle comparison. The reviewed corrections preserve
runtime guards and build each source branch with a concrete TypeScript type.
R6 passed all installation/build, scoped lint and full DB test-type gates,
47 ordinary checker/support tests and 125 replay-metadata checks. The full
functional owner executed 3,599 tests: 2,291 passed and 1,308 failed. All 266
tests in the original five properties passed. The failures comprise 35 fixed
OracleViolations, 1,130 generated failures and 143 failed clean calibration
prerequisites. They are not independent bug counts or mutation kills.
All 1,111 determinism checks passed, including exact matches for all 47 failed
R2 determinism units. Every phase finished, the final source guard found no
changed input, and supervision released all processes belonging to the run.

**Law and authority.** Existing exact-input, weighted-contribution and
publication laws remain unchanged. DeltaEvent supplies the prior-delivered-value
obligation. A lawful implementation may preserve a survivor or refresh it with
a balanced exact removal and current insertion. No callback allocation count or
global lifetime policy is selected.

**RED and receiving cuts.** The actual Effect joined-union property has 28
precise fixed histories: 19 pass and nine fail at semantic comparisons. All
sixteen numeric consumer/source/delivery cells and the three exact direct-source
cells pass. Date, record and signed-zero functional QueryRef replacements fail
at the first replacement after source application and linked actual Effect-owner
delivery/forwarding checks. Live-capture functional projections fail at the
first replacement through both source forms. Live-capture WHERE and HAVING
fail at retirement through both source forms. These fixed failures contain no
receiving-premise, runtime or recorder failure. Later replacement comparisons
receive no credit after an earlier failure. Three bound calibrations reject
their wrong observations; nine refuse their already-failing clean prerequisite.
The command remains the functional-owner command in the preceding entry, with
the same worker and run budgets.

The twelve ancestor fixed histories now retain each exact kind/placement.
Date and signed-zero cells fail at replacement. Record-reference cells fail
their ready/healthy check at child reentry. The latter are product-cut failures,
not proof that a value comparison or a mutation was rejected. Generated-unit
titles remain unsuitable evidence of the shrunk branch's coordinates.

**Reach.** Both fixed and random campaigns executed. The new Effect property
attempted 141 units per campaign, with 95 passing and 46 failing. These are unit
counts, not complete state minima. Failed campaigns, fixed histories and passing
determinism checks establish no complete generated-reach claim.

**Repair and limits.** After this BEFORE run, eight reviewed oracle, support
and registration files were adopted. An initial production candidate replaces
stateless functional SELECT, WHERE and non-grouped HAVING evaluation with an
existing D2 keyed reduction. Its retained output supplies exact removals;
current weighted input supplies replacements. It adds no external callback
ledger. GREEN and original-defect rejection for this candidate are pending.
Exact transport and grouped HAVING remain unchanged and open. A separate
source review identified an absent same-source-key, equal-time Date replacement
in the group representative owner; its added receiving histories still need
native execution before grouping changes. No allowance or class closure follows.

Raw results are `/tmp/db-replay-combined-before-r6-1207-results/reports/`.
The exact fixed Effect intake is
`/tmp/db-effect-joined-union-r6-native-qualified-intake-1207.json`; the matched
determinism and per-family inventory is
`/tmp/db-conservation-native-before-r6-provisional-intake-r1-1207/`.
Those bounded reviews preceded the final workflow receipts; the completed
workflow checks above supply that separate binding. No browser, framework or
provider handoff, full current-head audit or whole-cluster closure is claimed.

### Initial conservation candidate feedback (December 7, R7)

The first production candidate changes only compiler `index.ts` and adds
`functional-output.ts`. Grouping and joins retain the R6 production bytes.
The reviewed R6 oracle sources, models, histories, states, controls and run
budgets remain byte-identical. The shared helper uses D2's existing keyed
reduction to retain prior callback output; it does not reconstruct a removal
by invoking user code on a negative row.

All twelve validation phases finished and released their processes. Source
integrity remained exact. Builds, scoped source/test lint, full DB types,
47 ordinary checker/support tests, 125 metadata checks and 126 neighboring
ordinary tests passed. The unchanged functional owner reports 3,229 passing
and 370 failing tests. These complete owning properties pass:

| Property | Passing tests |
| --- | ---: |
| Grouped functional output | 98 |
| Published facade retirement | 128 |
| Weighted published-facade output | 734 |
| Actual Effect weighted output | 370 |
| Actual Effect grouped output | 98 |

These are test totals, not measured state counts or mutation closure. Exact
input and grouped predicate failures remain open. Checked failure replay,
complete generated reach and current changed-function mutation audits are still
required before a closure claim.

Independent source review also identifies a new candidate defect,
`FOUT-R7-01`: the reduction introduces structural hashing of its namespace
input. A direct functional predicate that ignores a cyclic source payload
previously needed no such hash. Its retraction rebuilds the namespace, so the
new input Index may hash that ignored payload and throw before retirement.
This is a static, supported hypothesis; it has no executed reproduction yet.
It keeps the candidate unready. Generated real Collection and Effect receiving
histories are being added to the existing functional owner for differential
execution on R6 and R7. The architecture's rejection of cyclic structural
results is not an allowance to broaden rejection to ignored source payloads.
No public-key-only input identity or prefix optimization is justified here.

The private report inventory and final receipts are
`/tmp/db-replay-conservation-candidate-r7-1207-results/reports/`; the normalized
intake is `/tmp/db-replay-conservation-candidate-r7-intake-1207.json`. The source
review is `/tmp/db-replay-conservation-candidate-r7-source-review-1207/`.
Local `pnpm_config_verify_deps_before_run=warn pnpm lint:changed` also passed
with the repository's accepted external-plugin notice. The environment setting
avoided an implicit dependency reinstall; it changes no lockfile or override.

### Group representative replacement coverage (December 7, R10)

The extended `group-result-key.representative` property passes on unchanged R6
grouping production. Both fixed histories replace an equal-time Date at the
same source key. The comparison requires the installed replacement and its
delivery to this live query before checking the exact current representative,
count and stable group key. Deleting the peer then distinguishes a current
representative from a retired instance.

All 298 owner tests pass, including both normal campaigns, the two new fixed
histories and all 34 calibrations. Five randomized builders enforce each new
replacement state's reach in each campaign. Each dedicated builder reports
five entries: 25 measured entries per replacement state per campaign from
those builders alone. Fixed histories contribute no generated reach.

This experiment did not reproduce the proposed Date-representative defect.
It supplies useful coverage and no justification for a production repair.
Other exact-input and grouped-predicate failures remain open. The qualified
receipt is `/tmp/db-group-representative-r10-green-qualified-intake-1207.json`;
the exact tested oracle source has SHA256
`2fb2c6e76ee9d44405bb00f69b02fc73e20d5e2e04e311096459c12d1c901e99`.

The subsequent ignored-source-payload receiving run, R11, stopped at fixture
TypeScript error TS2769 before its checker controls or oracle campaigns ran.
Its production sources were unchanged. It supplies no RED, GREEN, generated
reach or production-mutation evidence for that new property.

### Ignored source payload receiving comparison (December 7, R14/R15)

The new property belongs to the existing functional-projection oracle owner.
Its independent model tracks finite source id/value/revision and recomputes
predicate admission. An immutable, unselected payload may contain an object,
array, Map or Set cycle; a shared acyclic payload supplies the adjacent control.
This extends enforcement of ordinary functional inputs and contribution
conservation. It changes no product law and does not permit cyclic selected
values in DISTINCT, grouping or other structural-hashing operators.

The real Collection and Effect receivers cross direct and QueryRef input,
functional SELECT/WHERE/non-grouped HAVING, and both predicate directions.
Each history inserts, replaces, deletes and reenters its source row. Source
application, actual receiver ownership, payload identity and paired delivery
and forwarding precede the result judgment. Collection reads and events, Effect
batch and named events, event continuity, signed support, public errors and
terminal cleanup outcomes are compared through the shared checker.

On unchanged R6 production, **all 438 property tests pass**: 101 units in each
normal campaign, four fixed histories, 125 calibrations and 107 determinism
checks. All 100 declared states meet their enforced minimum of one randomized
builder per campaign. Each state was observed five or six times per campaign;
five is an observation, not the configured minimum. The random campaign seed
was `-1698168080`. The broader functional owner still has 1,308 failures outside
this property. Builds, scoped lint, DB test types, 47 ordinary checker controls,
the group owner and replay metadata checks pass.

The same oracle sources then ran on the unchanged R7 compiler candidate.
The new property has **194 passes and 244 failures**. Its Collection and Effect
object-cycle fixed histories both fail at `replacement: receiver runtime`,
before selected-result comparison. These are recorded public-runtime
violations, not selected-value mismatch kills or setup failures. The full
functional owner has 3,423 passes and 614 failures. All other validation phases,
including ordinary functional neighbors, pass. Both workflows completed with
unchanged source guards and released their task processes.

The five reviewed oracle, checker-export, registry and replay files were
adopted from the exact R14 source after its independent qualification. No
production repair follows from passing tests alone. The candidate's new input
boundary must preserve this law while repairing the separately demonstrated
exact-input and grouped-predicate failures. Checked failure replays, repaired
GREEN, current changed-function mutation closure and broader integration gates
remain required.

The qualified baseline receipt is
`/tmp/db-ignored-source-payload-r14-baseline-qualified-intake-1207.json`;
the complete per-state counts are
`/tmp/db-ignored-source-payload-r14-state-reach-1207.json`.
Raw reports are `/tmp/db-replay-opaque-before-r14-1207-results/reports/` and
`/tmp/db-replay-opaque-candidate-r15-1207-results/reports/`.
Their verified source archives have SHA256
`4309a65d437cc43346d352351b70a6c4fcf197c40d1547bdd0564352f7398a47`
and `8c2325eaa0e6f1f8c6977c2cc8e940d140c3886d0d6eca54a8aac8f9d3951805`.

Independent R15 review confirms that the fixed runtime failures follow accepted
source application. Initial owner and forwarding checks passed. At the failing
replacement, the runtime guard returns before the owner and linked-forwarding
guards; their acceptance at that cut is therefore unqualified. This limits the
receiving evidence and does not negate the public-runtime regression. The
observed TypeError says `Cannot hash cyclic structural values`; the diagnostics
do not identify its internal production call stack.

Direct replay of campaign seed `-1862273700`, path `0:0:0:0:0:0:0`, property
`includes-functional-projection.ignored-source-payload` and unit
`random seed: generated` reproduces `replacement: receiver runtime` on R7 and
passes on R6. The replay executes one test per source; 4,036 other registrations
are skipped by its exact selector. Both source guards remain unchanged and both
workers release their resources. The checked receipt is
`/tmp/db-ignored-source-payload-exact-replay-r2-qualified-1207.json`.

A subsequent independent design review found one missing neighbor: two
simultaneously active union branches returning the same explicitly authored
clean object. Existing union histories use separate records, an empty peer or
mutually exclusive branches. The exact callback-input and contribution laws
already govern this case. Its receiving comparison must run on unchanged
production before adopting the proposed identity transport. The review found
relevant existing coverage for inline child-only updates, copied QueryRef
negatives and grouped/DISTINCT boundaries; it established no additional
callback-per-call coherence defect.

### Strengthened event observations and shared authored inputs (December 7)

Independent source review found that signed final-result comparison alone can
accept a forbidden intermediate event: enter a wrong value, then update that
same key to the correct value. Both event continuity and the accumulated bag
can pass. The proposed ignored-payload successor therefore checks every event
value and update previousValue against the independent model's adjacent visible
rows before accumulating it. Its one-row, one-atomic-write grammar permits that
union without fixing event counts or the order of lawful refreshes. All 125
existing controls remain, with six additional balanced-corruption controls.
The source review is
`/tmp/db-functional-ignored-payload-event-values-r7-independent-review-1207/`.
It supplies no executed rejection or retrospective credit for R14/R15.

The shared-authored-union comparison likewise checks every event against its
constant model value before folding. Its four generated receiving cells cross
actual Collection and Effect receivers with direct union and FROM QueryRef.
The first combined validation, R17, stopped at fixture TypeScript errors before
any oracle campaign. A reviewed successor keeps each placement's locally
inferred Collection factory lazy, preserving construction and admission order.
Its model, comparisons, 42 controls, histories, states and budgets are unchanged.
The narrow source review is
`/tmp/db-shared-union-authored-input-r3-independent-review-1207/`.

R20 and R21 package both reviewed successors on unchanged R7 and R6 production,
respectively. A recovered launch receipt shows that R20 ran before the handoff
and completed all phases. Its remote completion summary reports 3,496 passing
and 614 failing functional-owner tests, with the shared-authored property among
the complete properties. Its source guard reports no changes. Full report
retrieval, comparison qualification and per-state reach inspection are pending;
these summary counts supply no new closure claim. R21 remains unrun. An attempted
duplicate R20 launch was rejected before execution by automatic approval review;
it will not be retried. Exact authorization for report retrieval and R21 is
pending. The separately reviewed compiler provenance proposal remains private
and unadopted.

The full R20 return subsequently verified all 41 inventoried report files,
every source-archive entry, all 13 completed phases and released task processes.
Builds, scoped lint, DB test types, 47 checker controls, 298 group-owner tests,
126 ordinary neighbors and 125 replay-metadata tests pass. This production
baseline is R7, the initial conservation candidate, not unchanged R6.

The shared-authored property passes all 67 tests: five units in each normal
campaign, four fixed histories, 42 controls and 11 determinism checks. Both
campaigns complete each of the four declared Collection/Effect × direct/QueryRef
receiving states through its randomized builder. Its passing result supplies
neighboring coverage; it does not establish a production defect or a repair.

The strengthened ignored-payload property has 200 passes and 244 failures.
Its 164 ordinary failures report the public-runtime violation at replacement;
80 further failures refuse an already-failing clean calibration prerequisite.
The six new balanced wrong-value controls pass on their clean acyclic histories.
All 107 determinism checks pass. Only the 20 acyclic states complete their reach
checks in both campaigns; the other 80 remain incomplete. New receiving guards
establish source application, actual ownership and linked forwarding before
the runtime violation. This evidence belongs to R20 and does not retroactively
change the receiving limits recorded for R15.

The workflow receipt is
`/tmp/db-replay-strengthened-before-r20-workflow-qualified-1207.json`;
the raw return is `/tmp/db-replay-strengthened-before-r20-1207-results/reports/`.
The separately approved R21 comparison is running on unchanged R6. No compiler
proposal has been adopted and no mutation gap or bug-class closure follows.

R21 then completed all 13 phases with unchanged source guards and released
processes. Its compiler sources are exactly R6: compared with R20, only the
compiler index differs and `functional-output.ts` is absent. Every test and
oracle source is identical. The full owner has 2,802 passes and 1,308 existing
failures outside the two new receiving properties. All other phases pass.

Both strengthened receiving properties pass completely: 444 ignored-payload
tests and 67 shared-authored tests. Raw normal-campaign reach records show
all 100 ignored-payload states and all four shared-authored states reached by
their dedicated randomized builders in both campaigns. Fixed histories,
calibrations and determinism checks do not contribute to those counts. The
same per-event comparisons therefore preserve the earlier implementation's
legal behavior while rejecting the R7 runtime regression and their bound
wrong-event controls.

After this comparison, the five exact tested oracle and registration sources
were adopted. The adoption changes no production source. Its preimages and
postimages are recorded at
`/tmp/db-replay-strengthened-oracles-adoption-r20-r21-1207/receipt.json`.
R21's workflow receipt is
`/tmp/db-replay-strengthened-before-r21-workflow-qualified-1207.json`;
the full per-state normal-campaign counts for both runs are
`/tmp/db-replay-r20-r21-two-property-reach-root-1207.json`.
Independent native qualification is frozen at
`/tmp/db-strengthened-companions-r20-r21-qualified-intake-1207/manifest.json`
(SHA256 `0d2b18ad578d73acff31f12512450a7263aa4bb859acb7881947dd9e0648479d`).
It retains every selected unit, per-state counts and each R20 failure cause;
it independently confirms the bounded results and their remaining replay limits.

The independently source-reviewed R22 packet overlays the private R16b compiler
proposal on these exact oracle sources. All other 3,154 archive entries,
including 2,490 oracle/test entries, remain byte-identical to R20. Its 13 phases
retain their commands and budgets, with candidate sources added to lint.
Execution was rejected before transfer by automatic approval review because the
workflow authorization named only R20/R21. Exact R22 authorization is pending;
the proposal remains unrun and unadopted. This is no GREEN or closure claim.

### Opaque provenance compiler candidate (December 8, R22/R23)

R22 ran the R16b proposal on the exact R20 oracle sources. Its first six
phases passed. It then stopped at the typed-fixture-lint phase on two lint
errors in candidate production source, so no test, type check or campaign ran:
`compiler/index.ts` had an assertion that the rule reports as unnecessary, and
`compiler/select.ts` had an import out of order. The assertion was also the
inference context for `readCompilerValue<T>`. Simply deleting it would widen
the destructured values to `any`. Raw reports:
`/tmp/db-replay-provenance-candidate-r22-1207-results/reports/`.

R16c (`/tmp/db-compiler-opaque-provenance-candidate-r16c-1208/`) changes only
those two lines. It passes the same tuple as an explicit type argument and moves
the import. Its other seven files are byte-identical to R16b. The R23 kit
(`/tmp/db-replay-provenance-candidate-kit-r23-1208/`, plan SHA256
`e0b0ee8f17cc20a0b0b0f4aa7e4662f32ce5143bec52868b49ee7b73010eee80`) is R22
with those two archive entries and the task paths changed. Its phases, commands
and budgets match R22. Of its 3,163 archive entries, only the nine production
overlay files differ from R20. No oracle, model, history, comparison, state or
budget changed.

R23 completed all 13 phases, with source guards unchanged and owned processes
released. Workflow receipt:
`/tmp/db-replay-provenance-candidate-r23-workflow-qualified-1208.json`.

| Phase | R21 (R6) | R20 (R7) | R23 (R16c) |
|---|---:|---:|---:|
| Functional owner | 2,802 pass / 1,308 fail | 3,496 / 614 | **4,110 / 0** |
| Ignored-payload property | 444 / 0 | 200 / 244 | **444 / 0** |
| Shared-authored-union property | 67 / 0 | 67 / 0 | **67 / 0** |
| Group owner, checker controls, neighbors, metadata | pass | pass | pass (298, 47, 126, 125) |

All six R20 failure families now pass: ancestor-input identity, joined-union
input, Effect joined-union input, predicate interval, Effect predicate interval
and ignored payload. The normal-campaign reach comes from raw reach records, and
fixed histories, calibrations and determinism checks are excluded from it.
Every declared state meets its configured minimum in both campaigns: 100 of 100
ignored-payload states (R20: 20) and 4 of 4 shared-authored states
(`/tmp/db-replay-r23-companion-reach-1208.json`). All 131 ignored-payload and
42 shared-authored controls pass, as do the six balanced wrong-value controls.

R20 (R7) and R21 (R6) are the RED results on unchanged production for these
same oracle sources. The exact R16c bytes are adopted in the task worktree.
Preimages and postimages: `/tmp/db-replay-r16c-adoption-r23-1208/receipt.json`.

Limits: this evidence covers the selected owners and their exercised histories
only. These items remain open:

- checked direct replays of the former failures on R16c;
- hostile and adjacent mutants against R16c, and a rebuilt changed-function
  mutation ledger;
- shipped-byte measurement and simplification;
- the browser/IndexedDB, framework, provider, Query DB and persistence
  receiving witnesses affected by the change;
- the legacy raw parent context and composed materializer/cyclic-input
  questions from source review.

No bug-class closure is claimed.

### Full-suite comparison, mutants and row-identity decisions (December 8)

**Full-suite comparison.** The selected R23 owners hid two cross-oracle
conflicts. The whole `@tanstack/db` suite (91,850 tests, six workers) was run
on R6, R7 and R16c in one tree:

| File | R6 | R7 | R16c |
|---|---:|---:|---:|
| functional-projection owner | 1,308 | 614 | 0 |
| `distinct-collision-oracle` | 0 | 0 | 64 |
| `virtual-row-fields-input-oracle` | 0 | 995 | 995 |
| ten subscription, hydration, docs and includes files | 44 | 44 | 44 |

- **The 44 failures** are identical on R6, R7 and R16c, including in
  single-worker reruns. Six of them read docs that the source archive omits.
  The rest remain open on this branch.
- **The 995 failures** are all `exit` / "callback not entered". The driver
  required a callback when a row exits, but retained output retracts without
  one.
- **The 64 failures** are `distinct-projection-admission` "cached functional".
  The exported-compilation driver retracted by an equal copy, and R16c
  identifies input rows by reference.

**Decisions.**

- **retained-output-retraction (2026-12-08):** a retraction removes retained
  functional output without invoking the callback.
- **row-identity-by-reference (2026-12-08):** a compiled query identifies an
  input row by its key and object reference. A retraction resends the exact
  object.

Both are recorded in the live-query ARCHITECTURE.md weighted-relations
section and in the coverage map.

**Audit.** The only production graph inputs are the live-query builder and
Effect. Both reach D2 only through `reconcileChangesForD2`, which resends the
object that it last sent for each key. A structural-identity candidate (R16d)
was also tested. It removed the 64 DISTINCT failures. It also broke
`includes-context-transport`'s unused-accessor law and 46
`joined-union-input` replaced-leaf tests (Date, record and signed zero). R16d
is not adopted.

**Oracle corrections, with evidence:**

- **`distinct-projection-admission`.** The driver now resends the object that
  it sent for the key.
  - RED: 64 failures on R16c with the old driver.
  - GREEN: 0 with the corrected driver; its 17 calibrations pass.
- **`virtual-row-fields-input` callback and direct-source.** A cut requires a
  callback only when it admits a positive contribution. A source exit admits
  one only on `joined-source`. Reach at a no-contribution cut records the
  established cut and its compared outputs.
  - RED: 995 failures on R16c.
  - GREEN: 4,908/4,908 on R16c, file-level reach included.
  - Mutant fixture: hiding the `joined-source` exit callback fails exactly 165
    histories, all `exit` / "callback not entered".
  - Production mutant: passing unmatched join sides through without a
    callback fails 851 tests, at union `initial` cuts.

With both corrections, the full R16c suite has only the 44 failures listed
above (run receipts under `/tmp/db-rule-a-r28-1208-results/` and
`/tmp/db-rule-a-r29-1208-results/`).

**R16c mutant campaign, functional and group owners.**

- **Killed:**
  - M01 (raw input hashing): 2,056 failures.
  - M02–M05 (WHERE, SELECT, flat HAVING and grouped HAVING re-evaluate on
    retraction): 189, 910, 182 and 106.
  - M08 (unretained intermediate finalization): 362.
- **Survived the whole suite:**
  - M06: QueryRef finalization ignores its clean public view.
  - M07: callbacks never receive the restored clean root.
  - M09: union branch identity omits the alias and public key.
  - M10: parent-route carriers hash the raw value.
  - M11: the correlation leaf uses equality, not exact identity.

  These are open gaps in changed functions. Each closes by an oracle kill or
  by removing code that the mutant shows to be unnecessary.

**Limits:**

- No generated history retracts by an equal copy, so no oracle checks that
  such a breach fails at the input boundary.
- The selected receiving witnesses, shipped-byte measurement and direct
  replays remain open.

### Surviving R16c mutants: gap report and closure (December 8)

**Gap report.** A scoped gap report (`oracle-gaps`, pinned framework
`b3dbde0`, seed 2326) ran the five survivors as authored mutants with
`--only authored:<id>`. It ran 57 owner files and 41,969 tests per unmutated
run, with 0 nondeterministic tests. All five survivors were `not-observed`
gaps: each mutated line runs, and no recorded value changes. The report is
provisional for one reason: five owner files fail outside their tests with
`Digest already called`. These are `virtual-row-fields-input`,
`virtual-row-fields-effect`, `virtual-row-fields`, `ordered-work` and
`source-health`. This matches the open TanStack/oracles `afterAll`
digest-capture defect. The first run selected no mutants because the ids
lacked the `authored:` prefix, and its result is void.

**Logging-only probes**, across the full suite:

| Mutant | Probe result | Conclusion |
|---|---|---|
| M07 | the clean-root path returned a different object than the stripped copy 339,042 times | needs an observation |
| M06 | differed 6,813 times, every one a `unionAll` with implicit selection, mostly in `virtual-row-fields-input` union paths | needs an observation |
| M09 | 0 identity collisions in 13,969 union-branch copies | see below |

**Closure:**

- **M11 (correlation leaf), removed.** The include child carrier's
  correlation value is read from its row, so the row identity determines it.
  The full suite keeps exactly the 44 failures already on the branch.
- **M10 (raw parent-route input), killed.** The new oracle property is
  `includes-functional-projection.ignored-include-payload` in
  `functional-ignored-payload-oracle.ts`. A correlated include child reads a
  QueryRef whose rows carry an unselected cycle, a shared acyclic value or a
  counting getter. The property declares 30 states with constructed builders,
  5 calibrations and a missing-reach control per state.
  - GREEN on R16c: 134/134.
  - RED on M10: 84 failures. The fixed histories fail at `initial: ignored
    payload reads` (the getter) and `initial: receiver runtime` (the cycle).
- **M07 and M06 (clean-root restoration), killed.** `virtual-row-fields-input`
  now requires a callback that receives a `functional-direct` projection to
  receive that exact Collection row. The authority is ARCHITECTURE.md:
  arbitrary function arguments keep their exact runtime identity, and
  row-identity-by-reference. A flat-union HAVING input adds the documented
  `$selected` context, so it owes no authored identity.
  - R16c: 4,908/4,908.
  - M07: 29 failures (flat union `select`/`where`, and the include
    `direct-source` callback).
  - M06: 16 failures (`union-query-ref`).
  - The same check fails 95 histories on R7 and 150 on R6. R16c closed this
    identity gap on every path.
- **M09 (union branch identity), partly closed.** `branchPublicKey` already
  begins with the alias, so the separate alias element is removed. The key
  part stays open. It distinguishes one shared object emitted under two keys
  in an include union, once a downstream re-key brings both into one
  reduction. No current history does this.

**Open:**

- ~~The M09 key-part gap.~~ Closed on December 9 by removal; see "M09 key
  part" below.
- ~~A whole-row structured selection hands consumers a copy.~~ Closed on
  December 9; see "Returned source row identity" below.

### Returned source row identity (December 9)

**Decision.** The maintainer chose exact identity for a returned source row
(2026-12-09). The copy was a side effect of the #1384 builder rewrite, which
turned `select(({ c }) => c)` into a spread so that root admission did not
classify it as a scalar selection. Nothing chose the copy to protect the
source row. `.fn.select(({ c }) => c)` already passed the row through.

**Grammar.** The shared virtual-row-fields grammar adds `structured-direct`.
Its receivers are the input properties (callback, inline and compiler cache),
the root, union, timeline and facade publication histories, and the
public-type law. The input oracle now has 1,190 root, 1,190 wrapped-child,
850 direct-child and 1,190 Effect callback histories, 204 inline histories and
408 compiler-cache histories. The alias-scope `captured-scope` grammar adds
`capturedRow` (eight cells).

**RED.** On R16c, 120 `structured-direct` callback histories failed with
`callback input is not the authored source row`. They failed on every receiver
and path; flat-union HAVING owes no identity, so union paths fail four kinds
of callback. The root, types and join-result-key oracles passed with the new
shape, so the copy changed only identity.

**Fix.** `processSelect` passes a returned alias's row through
(`compiler/select.ts`). The builder keeps the returned-alias marker
(spread ID 0) when it renumbers spreads. Without that, the returned alias and
`({ ...c })` had the same query IR and stable identity. The first attempt
missed this and still failed the 120 histories. `processRow` and the separate
scalar branch merge into one map.

**Review finding.** The first fix read the alias by name. A full-suite run
found that an include child returning a captured parent row then read the
shadowing child row (`includes-alias-shadowing.test.ts`). The alias-scope
oracle missed this because it generated captured spreads only, which used to
compile to the same IR as a returned row. With `capturedRow`, the name-read
code fails the four shadowed cells and the fixed example. The final code
resolves the reference through `compileExpression`, as a spread does.

**GREEN.** Ten focused files pass 7,855 of 7,855 tests.

**Mutants.**
- Copy the returned row (`{ ...value }`): 120 failures.
- Drop the builder's marker preservation: 120 failures.
- Return an absent row as `undefined` instead of an empty object: 24 failures
  (`join-result-key.whole-source` outer joins and root nullable selection).
- Read the alias by name: 5 failures (four `capturedRow` cells and the fixed
  example).
- A callback-view read (`stripInternalCallbackMetadata`) behaved the same as a
  raw read on every history, so it was not kept.

**Limits.** An absent outer-join row selects an empty object, with no
identity to keep. Exact identity of a captured parent row is not checked;
the alias-scope oracle checks its fields.

### M09 key part (December 9)

The union-from branch copy in an include child derived its identity from its
row and `branchPublicKey`. The key part is removed; the copy keeps its row's
identity. The stream key, `alias:key`, and the public key both follow from the
record key. Every operator that re-keys a record keeps the original key beside
the value: join inputs include it in their packet identity, top-K states key
by it, and parent routes include the row key in the route key. Grouping
merges equal values, but the copies differ only in the hidden public key,
which a group output does not expose.

A probe built the shape that the earlier analysis named. One captured object
was emitted under two keys by a QueryRef inside an include union-from, then
passed through plain, ordered-and-limited, and functional selections. Both
versions published `s, s, y`, and `s, y` after one key retracted. The full
suite then ran with the removal: 92,533 tests, with the same 38 failures as
before.


### Superseded replay setup (December 9, D2)

A newer truncate that starts inside a replay loader supersedes that replay
attempt at once. The maintainer decided on December 9 that truncate wins over
every earlier replay: truncate means that all existing data is no longer
valid. The superseded attempt therefore releases and acquires no further
lease, and the newest replay performs each remaining handoff. ARCHITECTURE's
sequential lease-replacement paragraph now states this rule.

Before this decision, the branch's setup loop continued after supersession.
With two demands it released the second demand's lease before the newest
replay acquired the first: `unload1` came before `load3:first`. `main` stops
the loop and releases `second` only right before reacquiring it.

The `subscription-reentrancy.replay-lease` property now has two histories with
two through four demands. A truncate from the first replay loader observes
whether each release is followed next by its own demand's acquisition. A
cleanup from that loader checks that cleanup owns the remaining leases.

- RED: without the loop's supersession check, 11 generated history units
  fail, each with `interruptedHandoffs: ["1->0"]`. Their other observations
  match the model.
- GREEN: the reentrancy oracle passes 1,052 of 1,052. All thirteen
  `collection-subscription` test files pass 8,109 of 8,109.
- Simplification: the check had a second half,
  `this.truncateReplayState !== replayState`. No legal callback in the middle
  of setup replaces the replay state and leaves a demand attached. Error
  listeners run only after setup. `reload()` inside a loader rejects as
  reentrant sync entry. Cleanup, reload from an unload, and unsubscribe all
  detach the remaining demands first. A mutant without that half passed every
  history and a scratch probe, so the half was removed. `main` still has it.
- Limits: the order of handoffs across demands is not checked. A reload from
  inside a loader is not a legal history.

### Stored metadata after a named notice (December 9, N1)

The sqlite persisted-session counterexample that this review found (seed
`-1003865903`) is not about a truncate, as an earlier trace said. The history
is `begin upsert(1) commit peer(2,reload) seed(1,bare) peer(2,row,keeps)`, and
it fails on `main` too. A notice that named only row 2 made the persistence
wrapper reread storage and hand row 1 the cached metadata that a bare seed had
replaced. Decision 18, as scoped by B′, keeps the seed's metadata after a
notice that names its keys. The repair, its reach state, RED, GREEN and
mutants are recorded in the eleventh round of
`2026-10-22-sync-metadata-session.md`.
