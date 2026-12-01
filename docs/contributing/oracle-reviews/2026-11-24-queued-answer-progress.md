# Queued backend answer progress review

The H02 investigation started on `5448f3850a2e5c46e39957496a2b7948c4450e21`.
The PR preparation review compared the working tree with `origin/main` at
`371e40d48739607cb4d2d53c898e80a1df00b5ae`. The only upstream change was in the
README. This record distinguishes the original repair evidence from defects
the preparation review found on the candidate.

## Contract and receiving paths

The live-query [architecture](../../../packages/db/src/query/live/ARCHITECTURE.md)
defines coherent publication (law 9), space bounded by retained work (law 13),
applied settlement (law 7), and failure ownership (law 16). The finite-answer
decision requires returning control to the host while replay holds publication
and a lazy demand change starts asynchronous acquisition. A terminal source
failure ends an unfinished window with its exact error. A completed window
remains settled. Ordinary synchronous acquisition retains its cut.

The Query DB receiving oracle uses the real `QueryClient` and Collection
adapter with finite predicate-only answers. The provider supplies one ordered
anti-join, inline and Collection-valued includes, cache conflicts, a peer
control, and bounded reload, failure and window schedules. Both Node and
Chromium use the same history and refinement check. The core ordered owner
also controls acquisitions, applied receipts and replay verdicts directly.
Those controlled sources establish core behavior at their boundary.

## Original failures and checks

The original finite answer starved while replay alternated demand between
independently keyed caches. A shared key and a no-include plan removed the
feedback premise. Broad graph yielding also broke ordinary synchronous
truncate histories. The implementation yields only inside the reload-owned
publication hold while asynchronous demand leaves graph work queued.

The neighboring H02 failures involved receipt ownership, premature facade
publication, and a synchronous ordered continuation. The existing owners
check the minimum source and application receipts while the result is private,
the old visible rows, and complete root, facade and downstream publication
after release. The literal-true initial ordered preload checks the synchronous
path. A source that truncates inside that call invalidates its continuation.

The original candidate passed 238 targeted Node tests and 86 Chromium
witnesses. Stock selections rejected 63 paused-graph, six sibling-replay, and
five subscriber mutations. The scope of those selections was the named pause,
replay and subscriber regions. The changed-function mutation inventory is
broader.

## Preparation review checks

* The replay manifest's literal-owner, named-owner, and seed-and-path checks
  each failed on the initial candidate. They pass when generated registry
  entries select the random/replay campaign and each literal points to its
  registration. `ivm.graph-pause`, seed `20261124`, path `0`, unit
  `random seed: generated` reports one witnessed execution through the
  guarded replay command.
* The graph-pause oracle crosses forward and reverse operator registration.
  Each dedicated construction reached a pending pause five times on each
  campaign. A mutant that resumes by scanning only after the previous
  operator leaves earlier work pending and fails both reverse constructions.
  The forward controls pass. The finalized and unfinalized cuts plus a
  deterministic operator-visit guard distinguish the six initial stock
  crashes, unvisited branches and timeouts. All 14 stock mutations of the
  changed D2 function then fail the refinement check.
* An ordered window awaiting independent replays keeps the exact provider
  error if either fails. Reuse of one held replay across serial failed windows
  exposed growth in native Promise reactions. A same-peer history and its
  no-peer control measure this work and compare each window verdict. Two
  deferred partial moves also exposed inheritance from the settled window
  instead of the current request. The ordinary and fully specified controls
  distinguish that law. The initial candidate failed eight Node cases and
  three Chromium cases. The repairs passed 170 Node tests and 47 Chromium
  witnesses. Restoring either defect failed the relevant comparison on both
  hosts and passed its neighboring controls.

## Oracle requirement audit

| Requirement | Evidence and remaining scope |
| --- | --- |
| ORC-001 | The architecture supplies publication, settlement, lifecycle and work laws. The receiving law is limited to finite Query DB responses under the named cache and replay premises. |
| ORC-002 | The Query DB model filters and sorts authored source facts from scratch. The receipt laws use distinct controlled provider outcomes and compare their exact identities. |
| ORC-003 | The receiving code names the shared history, model, driver and checker. The ordered and facade owners keep their controlled boundary beside the comparison. |
| ORC-004 | Reconstructed conflict, shared-key, no-include, reload-replacement, retirement and ordered continuation cases have distinguishing neighboring controls. Independent facade persistence raises the scope question below. |
| ORC-005 | Node and Chromium observe native task ownership, public window settlement, callback-time root and child values, downstream rows and underlying acceptance/application receipts on their respective paths. |
| ORC-006 | Original-defect overlays and stock selections detect incorrect output and settlement at named checkpoints. The scope of the wider changed-function selections remains open. |
| ORC-007 | Generated registrations name separate fixed and random campaigns. The guarded graph-pause replay supplies an exact property, seed, unit and path. |
| ORC-008 | Keeping terminal and recoverable outcomes separate matters because the next window can retry recovery. Keeping a pending root application separate matters because the provider can answer before that receipt applies. |
| ORC-009 | The model distinguishes sync runs, replay, acquisition, acceptance, application and publication. Construction-only labels name test premises. |
| ORC-010 | The workers bound the failing host and preserve the first mismatching observation. Overlay outcomes identify setup, no progress and comparison failure separately. |
| ORC-011 | A second reference implementation was not required for the stated anti-join recomputation; the review challenges its execution premises through the shared-key and no-include controls. |
| ORC-012 | This record identifies the compared base and the observed checks. Final worktree evidence and open requirements are recorded below. |
| ORC-013 | Held and released application, current and obsolete failure, ordinary and reload-owned replay, and forward and reverse D2 registration distinguish neighboring boundaries. |
| ORC-014 | The real Query DB hosts supply the finite application premise. Controlled wrappers establish core behavior with their declared commit timing. The first-party persistence path needs its own evidence for a persistence claim. |
| ORC-015 | Dedicated constructions reached the named graph and window states. Removing pending graph work or window-wait evidence fails the shared refinement checks for their generated constructions. |
| ORC-016 | Generated properties use shared model inputs in Vitest and the wire-compatible declared comparisons in Playwright. Ordinary replay-registry integration tests remain separate. |


## Preparation snapshot

The comparison base is `5448f3850a2e5c46e39957496a2b7948c4450e21`.
The nine-file regression selection passed 1,233 Node tests. The Chromium
configuration passed 122 receiving checks with zero flakes. A scoped
TypeScript check and oracle lint passed. The replay registry selection passed
its owner and replay-mode checks. The wider replay run had 110 passes and 15
runner or dependency setup failures.

The terminal window constructions cross source crash and failed first load
with active and deferred requests, with and without a graph pause. They check
late admission with provider work both held and already settled. The original
window can observe false success or the wrong outcome. The repaired receiver
keeps the original failure identity at admission and settlement. Omitting
active rejection, deferred rejection, or admission rejection fails in four
Node and Chromium host/cause cells each. Invalid limits and previous
successful windows have separate controls.

The controlled facade wrapper carries real Collection writes through an
immediate or delayed commit. The Includes and bucket oracles passed 361 Node
tests and 22 Chromium checks. Eight isolated mutations each failed at an
application, retained-work, rejection, or next-use checkpoint. These checks
establish the named controlled wrapper behavior. A wrapper that copies the
public begin options or shallow-copies the rows still exposes stale child
state and suppresses a later child-only publication on the candidate. A
first-party SQLite receiving run has yet to establish persistence behavior.

The root and a separately persisting facade produce an authoritative mixed
callback snapshot on the base and candidate. The Include publication owner
needs a receiving history for the agreed interaction between the two queues.
A real index failure after root acceptance initially left the receipt pending.
The maintainer chose terminal failure for the root and original-cause
rejection for its unapplied receipt. The Includes grammar distinguishes failed
application from fulfilled acceptance, and from a subscriber throwing after
successful publication. Independent review added three-facade faults and
public failure-notification reads. A second throwing index during rollback
must leave the primary cause intact and allow restoration of every other
facade. Healthy siblings must have their prior rows by the time the failure
notification runs. A later buffered root offer and new graph input must obey
the terminal result. The ordered receiver checks the unfinished window,
next-use window, and the last settled window at the failure cut. An unchanged
request after the crash cannot offer a root commit. The terminal-routing
omission returns the right error through a later boundary but offers a root
commit, which the new observation rejects. The pre-repair receiving histories
failed on both hosts. The final C12 runs passed 1,025 Node tests and 32 Chromium
witnesses. The probe excludes independently persisting facade and SQLite
durability, which require their own receiving evidence.

The changed-function audit is still partial. The D2 selection rejected 14
stock mutations. The initial subscriber selection rejected 13 of 16.
Constructed final-demand removal checks that a window can finish while its
obsolete provider remains held. The source-health owner crosses a required
lazy acquisition failure with initial-query readiness and checks the public
query status. An existing fixed replay supplies a stable check of the failure.
The revised subscriber method omits synchronous demand participants. A
replacement history starts the new joined request before letting the obsolete
provider answer, then checks old and new window verdicts. The Node driver also
observes whether the owned initial failure escapes as an unhandled rejection.
The seed `20261124` selection rejects all 27 stock mutations of
`CollectionSubscriber.setDemand` and `CollectionConfigBuilder.beginDemand`.
Broader same-seed retention remains open.

The standard size comparison measured the app scenario at 2,264 additional
gzip bytes and 1,782 additional brotli bytes. The local checkout resolves
some dependencies through an adjacent worktree, which changed vendor paths in
the per-file output. Recheck size with matching dependency installation after
the remaining production changes.


## Integration after terminal facade failure repair

The ten-file selection passed 1,808 Node tests. The Chromium configuration
passed 136 receiving checks with zero flakes. Scoped TypeScript and oracle
lint passed. The guarded `includes-collection.accepted-application-window`
replay ran one case at seed `20261124`, path `0`. A follow-up to the ordered
receiver's test typing passed its targeted Node and Chromium checks.

The local evidence manifest lists 60 changed package and workflow files as
Git blob ID followed by path, sorted by path. Its SHA-256 fingerprint is
`bfe27c322dec894710fe27e4efd9169542cbf8ce1b02faf03e874cc53ad6f109`.

Facade persistence and wrapper identity remain open. Same-seed retention
across the wider change remains unverified. The scoped D2 and demand reports
judge the listed functions.


## Coherent publication across facade queues

The existing Coherent publication law already requires complete root and facade
rows in synchronous reads, change-event payloads, and downstream queries. When
a persisting local transaction holds an affected facade, the graph result
remains private until all affected queues can apply. Acceptance can precede
application. The applied receipt stays pending until publication. An unaffected
persisting facade allows the result to publish independently of its hold.

The held-root and facade-queue properties construct both settlement orders,
optimistic and nonoptimistic edits, root rollback, two affected facades,
child-only output, and a later root offer held outside core acceptance. The
ordered-window property constructs affected and unaffected cases and compares
window settlement, complete rows, and the prior settled window. The original
source failed the related facade and ordered conditions in Node and Chromium.
After the first repair, an index fault in an earlier queued facade still let
a later accepted root report success. That trace failed the new exact-cause
comparison in both hosts before its repair. The passing check observes the
prior root base during the crash callback and after settlement.

The final integration passed 1,874 Node tests and 155 Chromium checks with
zero flakes. Scoped TypeScript, replay registry, and oracle lint passed.
Wrong-behavior overlays expose early root publication, early settlement of an
ordered window, a split across two independently held facades, an unnecessary
hold from an unaffected facade, an older publication stalled by a newer
unaccepted offer, and a successful root after an earlier facade crash.

The reviewed path manifest has SHA-256 `907b6db86f11cbd27488ae4c35df2de66a841d4fc8db7bc91c1e0515696bd9ba`.
The typical app bundle grew by 2,604 gzip bytes and 2,060 brotli bytes against
the merge base. The application waits reuse the existing facade delta hold
and Collection sync queue. Single-facade child-only writes still use their
normal Collection queue, which preserves their ordinary optimistic settlement.

The wrapper-copy regression and wider mutation retention remain open. The
predecessor-fault comparison protects the later root. Rollback of an already
crashed standalone facade's exposed base needs a separate observation at its
own crash callback.

## Facade eligibility during held application

Coherent publication waits for the queues of the Collections the graph
result still affects, after consolidating its deltas. The earlier grammar
held an affected facade until its local persistence settled. It did not
retract that facade's only private write or start a new hold before the root
processed a readiness notification.

The facade queue property constructs both histories. The retraction compares
source and facade membership, receipt acceptance and application, and
subscriber payloads and reads while the facade mutation is still persisting.
The second history starts a new mutation synchronously in the predecessor's
facade callback. Its model preserves the older coherent publication and
requires the same root receipt to apply with the later publication after the
new mutation settles. Both runs use ordinary Collection callbacks over a
controlled source.

For the retraction, both Node construction campaigns reached five histories
each and the Chromium witness reached the same state. Three additional inputs
on each host passed with the frozen adapter. Deleting its wake-up or retaining
the cancelled row or its empty bucket failed at the retraction checkpoint.
For the renewed hold, three inputs passed on each host. Keeping a consumed
readiness listener in the adapter's registry failed at the later receipt's
application checkpoint on all six runs. A microtask started from the
predecessor's callback initially allowed the root to apply first. The witness
now starts the new mutation in the callback itself and therefore establishes
the intended order.

The adapter now stores one hold with its deltas and resume callback. Root
holds use the already deduplicated microtask to recalculate eligibility after
merging new child output. The adjacent held-activity rollback oracle replays
the same private intervals through accepted offers and observes the same
retention and retirement law. These witnesses cover two source transactions
and locally controlled holds on two facade Collections.

## Failed index installation

The applied receipt and exposed authoritative base describe the same
successful application. A queued facade index fault previously rejected the
later root's receipt while leaving the facade's own receipt pending and its
failed rows visible. An index fault on the root itself exposed the attempted
root and facade rows and left the root receipt pending. The ordinary index
owner and the Includes receiving comparisons reproduced both cases. The
repair restores the prior authoritative base and each prepared facade before
crash callbacks and rejects the captured applied receipts with the original
cause. Later work already accepted through an independent sync transaction
can still apply. Throwing subscribers after successful application preserve
the fulfilled receipt. Node and Chromium rejected the variants that retained
the failed base, skipped related restoration, or left a receipt pending.

A failed indexed source replacement also started a truncate replay too
early. Node and Chromium observed an unnecessary abort and a new load
against a crashed source. The public truncate callback retains its
synchronous clear cut. A transaction-ownership control rolls back an
optimistic mutation in that callback and rejects moving the callback after
index installation. The internal replay now starts after index installation,
before source change delivery. Successful replacements still acquire and
publish through the existing replay barrier.

## Receipt identity and application reentry

A successful queued facade write remains successful if that facade later
crashes during an independent local mutation. The previous eligibility
calculation inferred the write's failure from the later Collection status
and suppressed an unrelated root and sibling update. The repair observes
the earlier write's own applied receipt. The generated histories compare
that receipt, the independent crash cause, the unrelated publication, and a
control with an intervening publication. Node and Chromium passed the
repaired cases and the existing genuine predecessor-failure controls.

A custom index can start a new local mutation on a second affected facade
while the first facade is preparing its rows. The existing preflight check
passed before the second mutation started. Node and Chromium then observed
a split update in immediate, resumed, and child-only graph application, with
optimism enabled or disabled. The repair holds affected facade callbacks
while it prepares the result. If a later facade's queue becomes ineligible,
it restores the earlier facades and releases the unwritten facade's local
callbacks over the prior graph. After the mutation settles, the same
accepted root receipt and every facade change publish together. The
immediate pre-acceptance failure path and prestarted facade holds have
separate controls.

The reentry histories start a local mutation on a facade that this graph
turn has yet to write. The known-defect replay starts a mutation on an
earlier facade from a later facade's custom index, then throws. The first
crash callback reads the earlier facade's proposed authoritative row. Its
optimistic mutation has already sent those proposed fields to its mutation
function, and its subscriber still holds the prior row. A compensating
write waits behind that mutation. Both hosts reproduce the failure at the
first crash callback and pass the neighboring successful application.
Closing this path requires keeping proposed rows private from mutation
admission during preparation. Restoring the rows later cannot change the
snapshot already sent to the mutation function.

An additional listener history retracts and reintroduces a write to one
facade while a second facade keeps the root held. After the second facade
settles, the first must still be able to release the same applied receipt.
Both hosts reject retaining the old, detached listener in the registry.

## Configured sync wrappers

Copying public begin options and row messages used to lose the association
between the root's sync transaction and its facade publication. The shared
comparison samples synchronous callback reads and the return from the
actual core commit. A private, sync-run-scoped association on the original
commit signal now preserves that association through immediate and delayed
forwarding. The Node and Chromium controls also preserve forwarding of the
original begin options. Omitting the association reproduces stale child
rows at the synchronous commit return.

The current public sync boundary also permits a wrapper to forward only
public options and copy or omit the signal. A forwarded graph transaction
and an independently authored root transaction can then present identical
options, rows, and signal to core. The first needs the facade deltas and the
second needs the ordinary root write. The [known-defect witnesses](../../../packages/db/tests/query/includes-known-defects.test.ts)
preserve both forwarding timings. The first-party SQLite wrapper forwards
the original options and signal. A real SQLite check also showed that its
durable codec cannot serialize a live Collection facade as a row field.
Persisting flat source rows is a separate receiving path.

## Mutation audit

The Collection-valued Includes oracle ran against all 2,423 stock mutations it
reaches in the starting candidate's changed functions, at seed 20261124.
The run rejected 842 by law. It reported 838 survivors, 651 unreached
mutations, 53 timeouts, 29 crashes and 10 setup errors. These counts reflect
the CLI's static call-tree ownership across eight production files.
The starting adapter alone had 249 law rejections and 158 gaps. An
intermediate same-seed run rejected 263 of 407 adapter mutations and
retained every killing stable key still present in that candidate. That
run predates the late-hold and receipt fixes.

The next adapter run compared 448 mutations. It rejected 296 by law and
reported 152 gaps. It initially lost two killing keys from the intermediate
run. One skipped eligibility before a known blocked facade, which the
rollback path could mask. An index observation now checks that scenario
before any attempted installation. The other dropped the no-change result,
leaving a stale root hold after the root receipt fulfilled. The new
child-only suffix checks that the next output can apply. A same-seed rerun
rejected both exact mutations. The rest of the current adapter results
stand at the preceding test snapshot.

The detached-listener mutation also fails the follow-up CLI run. In the
portfolio run, the nested-facade space property now compares whether a
legal tree reaches initial publication. Removing either missing-facade
check fails that comparison. The rollback snapshot no longer records
order tokens twice. It retains the original row objects, whose tokens
remain in the facade's WeakMap, and the neighboring rollback campaign
preserves its ordered-row comparisons.

The integrated selection passed 1,793 Node tests and had two expected
wrapper failures. Chromium recorded 184 expected outcomes, including the
same two wrapper failures. Both hosts reject publishing without rechecking
facade eligibility, delivering an optimistic callback during partial
preparation, retaining a fulfilled predecessor, and starting replacement
replay from the raw clear callback. The full static owner inventory extends
into shared Collection, index, compiler, and query code. Its unchanged
functions still need a complete same-seed run and a law-by-law disposition.
The later focused Node run passed 991 cases and reproduced three expected
failures, including the already-written facade. Chromium recorded 187
expected outcomes. The subsequent listener and stable-key tests passed
their targeted Node and Chromium runs.
The final facade selection passed 540 Node cases and recorded 80 Chromium
outcomes, with three expected failures on each host. The replay guard
suite passed all 125 cases, and direct guarded replays executed one
constructed history each for the resumed facade hold and the failed
indexed snapshot.

The shipped-size comparison against `5448f3850` measured 3,183 more gzip
bytes and 2,532 more brotli bytes in the typical app scenario. The Includes
scenario grew by 4,304 gzip bytes and 3,581 brotli bytes. Keeping a single
facade hold and reusing rollback snapshots reduced duplicate state. The
indexed application rollback still needs prior-row information until
installation succeeds, and the application wait now observes the actual
predecessor receipt.

## Indexed insert and replay follow-up

The held-root oracle now crosses successful and failed index installation
for a new root key. It compares both key membership and row values before
application, in crash callbacks, and after settlement. The same-seed
Includes run rejected state mutations M13 and M18. The first restored the
new key with an undefined value and the second left the proposed row in
place. The old value-only check accepted the undefined-value case.

Subscription replay registers during synchronous truncate dispatch. The
only dispatcher sets the registration list before invoking listeners, so
the unused immediate-start fallback has been removed. The indexed
replacement comparison rejected early replay on both hosts for the
failing snapshot and ordinary truncate, with the successful replacements
as controls. The portfolio CLI also rejected M578 at the indexed snapshot
failure. The forced-queue survivor M577 belonged to the removed branch.

The prepared-facade failure comparison also checks the original and
modified rows captured by the independent optimistic mutation, its
notification, and its final settlement. A calibration supplied the expected
base at the crash and application checkpoints while preserving the real
captured rows. The comparison still rejected the proposed source value in
the mutation's original row. The repair needs to keep the proposed value
private before the mutation is authored.

The current Collection state and live-query builder stock passes finished
with 254 law rejections out of 556 and 202 out of 694, respectively, on the
earlier frozen candidate. The wider pass had reached Collection sync when
these follow-up histories were verified.

The four-file Node run passed 1,028 cases with three expected failures.
The indexed root and truncate Chromium selection passed eight cases.

## Wrapped signal reuse and reentrant publication

The public sync signal supplies an abort decision at commit. One accepted
graph offer owns one facade application under Coherent publication. The
wrapper-copy histories now follow immediate and deferred delivery with a
child-only change and an independent root commit that reuses the original
signal. Each wrapper timing reaches five constructed histories per Node
campaign and one receiving history in Chromium. The independent commit
returns with its root write visible, its callback sees the later child
value, and the facade emits no old update. The next host turn confirms
acceptance and application of the independent write. At seed 20261124 the
gap CLI rejected
`collection/sync.ts:M199`, the mutant that leaves the graph application
attached to its consumed signal. The histories keep the original signal
un-aborted throughout. They exercise no third-party persistence adapter.

The earlier successful reentry control allowed the graph to apply while the
new optimistic transaction was persisting. The authority for the corrected
prediction is the affected-facade hold in Coherent publication. The graph
has accepted its output when the later index runs, and every synchronous
public read and newly admitted mutation still uses the prior published
snapshot. If the index succeeds, the new mutation holds graph application
until it settles. If preparation throws, acceptance stays fulfilled, the
root crashes, and the applied receipt rejects with the exact cause.

Five generated Node histories per outcome fail on unchanged production.
With proposed value 5, a later index reads root values `[0, 0, 0]`, facade
values `[5, 5, 0]`, and key 2 under index value 5. The same key is absent
under published value 0. On success, application fulfills while the local
mutation is still persisting. On failure, the first crash callback reads an
earlier facade base of 5 and its live read differs from the last delivered
change. The Node and Chromium known-defect witnesses require the appropriate
application or crash checkpoint. The scratch probe records the full trace
and the generated cases in `prepared-facade-public-cuts.json`.

Closing the reentry defect requires private preparation of every participant.
After fallible callbacks complete, the application must recheck the root and
all affected facade queues, then install their rows and indexes before
delivering callbacks. Reentrant local changes must keep their independently
authored snapshots and notifications if the graph draft is discarded.
The public `createIndex()` returns a live index instance. An arbitrary
custom index can mutate a closure shared with its lookup method even if
core calls its update on a fresh instance. A retained reference can observe
that mutation synchronously. Guaranteeing coherent lookup through such
indexes requires their cooperation in private preparation. No production
repair for this case is included in this pass.

The finished frozen changed-function audit ran 2,740 candidates. Laws
rejected 999. Another 927 survived, 706 were unreached, 40 crashed
production, 57 timed out, and 11 had setup errors. These counts describe the
frozen run before signal reuse coverage. The ownership inventory also names
14,809 mutations outside changed functions.

The rank-only move now checks a root reorder with two stable, nonempty
facades through direct, immediate wrapper, and delayed wrapper delivery.
Under Coherent publication the attached observer gets one empty change
batch with the newly sorted keys and one layout revision. The prior
observer snapshot stays visible until a delayed wrapper forwards the
offer. Each delivery reaches five constructed histories in each Node
campaign and one Chromium receiving history. The same-seed CLI rejected
builder mutants M842, M844, M850, and M871. The M850 control still changed
the Collection's key order, while the already attached observer saw no
callback and kept its earlier snapshot.

Transient children also cross accepted root batches that accompany their
insertion and retraction. The compared release cut requires the final
root and facade rows to publish with no key validation for the cancelled
children. This follows the Space law's bound by current output. Both the
child-only and accepted-root paths reach five constructed histories in
each Node campaign and pass the shared Chromium comparison. The same-seed
CLI rejected adapter M76, which stops compacting cancelled facade deltas
when core accepts the next root batch. The witness measures work at
release, with at most 15 transient keys.

The final Includes selection passed 523 Node cases and reproduced four
expected failures. The Chromium publication witness recorded 62 passing
histories and the same four expected failures. TypeScript and the oracle
lint passed. The audit of the unchanged functions began on the same frozen
candidate as the changed-function audit. Its results still need targeted
reruns for the new comparisons.

## Owner cleanup and malformed canonical keys

Nested materialization makes the live query responsible for disposing
its facades. The applied-settlement and cleanup laws distinguish an
accepted application that has not published from one already visible
in a root callback. Constructed histories clean up at both cuts. The
callback case changes the root's route and observes its empty retiring
facade and its ready destination before cleanup. Both are disposed when
cleanup settles. The held application rejects with AbortError. The
callback's application remains fulfilled. Later persistence settlement
and source work leave the retired run untouched. A restart creates fresh
facades and the old facade's subscriber receives no graph changes.

Both cleanup histories reach five constructed histories per Node campaign
and one real Chromium history. The same-seed CLI rejected adapter M363
and M513 for missing disposal and M468 for losing the departing facade
before a root callback can clean it up. The mutation numbers changed
from the frozen audit. The reports match the operations by stable key.

The adapter's existing prevalidation treats an invalid canonical key as
a contradictory graph output. The rollback owner's constructed histories
put a legal prefix and a null, boolean, or object key in one facade's
next flush. The receiving facade must keep its original rows, emit no
event, and open no sync transaction for that invalid output. The same-seed
portfolio CLI rejected adapter M268, M480, and M555. They skip preparation,
disable the key-domain check, or defer the key check until after opening
the transaction. This fault injection ends at the adapter boundary.

Node passed 577 cases and reproduced the same four expected production
failures. Both cleanup histories passed the Chromium receiving witness.
The guarded replay ran one constructed null-key history at seed 20261124
and path 0. TypeScript, oracle lint, and diff checks passed.
The audit of unchanged functions remained live at its Collection state
batch. Private retired-entry duplication after abort still has no public
distinguishing witness in the reviewed rollback shape. That mutation
remains open pending a stronger witness or an explicit allowance.

## Authoritative membership across queued roots and snapshots

Coherent publication classifies balanced root changes using committed
last-write and truncate semantics. Three Includes histories update an
earlier queued insert while an optimistic delete hides an existing root.
One keeps an independent empty snapshot open. Its later aborted commit
rejects acceptance and application. Another wrapper forwards a complete
canonical root result as a snapshot, preserving the graph commit's
application identity. Its snapshot omits a previously applied key and an
earlier queued insert. It remains accepted and held after root persistence
settles, until the required facade can apply.

The model checks underlying root writes, exact membership at each lookup,
and one shared lookup for the balanced writes in a flush. The insert-only
offer uses no lookup. Before release, the compared views retain the prior
root and facades. At release, exact root and facade payloads and their
callback-time reads match the source, with the original facade still
attached to its retained root. The snapshot path probes omitted keys
through the actual lookup used by the subsequent graph offer. The final
balanced writes themselves name keys that remain in the canonical graph.

The derived-publication owner separately sends an ordinary prefix, an
optional complete snapshot, and a later insert/delete through real
reentrant sync callbacks. Before the outer callback returns, it compares
the applied base and exact accepted membership. A separate cut compares
the final base after the queued receipts settle. It uses no synthetic
queue and makes no assertion about the receipts' return representation.

Each Includes schedule reached five constructed histories in each Node
campaign and one Chromium history. The final same-seed Includes-only
report rejected 12 previously open mutations across the ordinary, open snapshot,
and accepted snapshot paths. M384, M385, and M386 fail the accepted
snapshot comparison. Separate authored overlays that build membership
eagerly or rebuild it for every balanced write fail at the insert-only
and balanced-update checkpoints respectively. The derived-publication
portfolio also rejects the snapshot mutations and the false membership
fallback in its direct Collection receiver.

The integrated Node selection passed 638 cases and reproduced the four
open production failures. All three new Chromium histories passed.
Guarded replay executed a constructed accepted snapshot in each owner.
TypeScript, oracle lint, and diff checks passed. The full unchanged audit
completed its Collection state batch on the earlier frozen candidate and
continues with the live-query builder. The targeted reruns use the same
seed and current sources.

## Cleanup from an index callback

Cleanup start invalidates the sync run. If it begins inside a root or
facade index callback, an application that has yet to publish rejects
with `AbortError`. Acceptance still fulfills for an already accepted
transaction. A route change already visible in the root subscriber
continues to have a fulfilled applied receipt.

The held-root owner constructs all eight combinations of root or facade
index, immediate or held application, and a returning or throwing
callback. Node and Chromium reproduced rows returning to a cleaned-up
root, callbacks from the retired run, and a retired root becoming
crashed. After the state change, a separate receiving comparison showed
that immediate cleanup from a root index still appeared to fulfill its
receipt. Both hosts compared the correction with the same history.

Core now rechecks the run after related preparation and after updating
indexes. It reports an aborted receipt across cleanup even when the
commit call is still on the stack. The facade adapter ends its own
preparation immediately and releases later pending changes. The adapter
comparison reached a retired flush that formerly restored both entries
and later pending output.

Node passed 1,150 cases and reproduced the four previously recorded
expected failures. Chromium passed all ten cleanup cases, including
the two neighboring cleanup cuts. No provider durability or arbitrary
custom-index read guarantees follow from these histories.

## Sync publication identity through wrapping syncs

Coherent publication binds the live-query root and its affected Collection
facades to one accepted sync transaction. A wrapping sync can copy its begin
options and use a separate cancellation signal. It now forwards the exact
`publication` value in the begin options. Core consumes that identity once
at commit. The original commit signal remains a second way to carry the
identity for existing wrappers that already forward it.

The Includes owner constructs immediate and delayed forwarding, each with
and without an equal independent root write before delivery. The independent
write can apply with the prior facade rows. The forwarded graph transaction
then applies its own complete result. The model compares synchronous core
commit returns, exact change batches and callback-time reads, and both receipt
stages. The Node campaigns reach five constructed histories per schedule.
Chromium runs the same comparison through its receiving witness.

At campaign seed 20261124 the sampled comparison ran 20 new histories on
each host. Before the change those histories failed at core commit return
with the prior facade rows. After the change all 20 passed on each host.
Ignoring the begin option in core reproduced all 20 failures per host.
The gap CLI additionally rejected omission of the forwarded signal identity
and reuse of the consumed identity. Its targeted report has three checks and
zero survivors. A separate 12-candidate sample of the entire sync file found
eight gaps in other paths. The sample includes reload, deferred startup,
duplicate-key diagnostics, and subset-operation observations.

Two known-defect schedules retain the prior wrapper behavior for migration
evidence. A wrapper that projects both carriers sends the same arguments to
core for an independent write and for a graph transaction. This observation
supports the forwarding obligation. The SQLite wrapper forwards the options
at the point where it hands the transaction to core. Its durable codec cannot
serialize a Collection-valued row, so the receiving comparison here uses a
controlled wrapping sync rather than asserting SQLite durability.

Follow-up review reproduced an ambiguity in the original signal fallback.
While a graph offer is pending, an independent root commit can reuse its
signal. The independent commit consumes the graph identity and publishes
the facade update early. Core sees the same inputs as it receives from a
legacy wrapper that preserved only the signal. The Node and Chromium
receivers each reach five histories at both forwarding timings and report
the difference at the independent commit return. Removing the fallback
requires those wrappers to migrate to the explicit begin option.

## Private preparation observations

The Node and Chromium receivers each reached five histories for each of
four cases. They reproduce premature visibility through the earlier
facade's rows, the earlier and active index handles, and the input to a
new optimistic transaction. They check exact optimistic events while
application is held, including the absence of graph events. A merely
pending transaction permits graph application and still uses its complete
authored row. A newly registered index must initially reflect the prior
public snapshot and take part in the next publication. All four cases
remain open on production.

Preparation must retain the installed row map and its order for readers
holding `collection.base`. Collection row deltas can reuse the sync
projection's reduction. Separately, built-in index writes need a private
storage representation so that the index's fallible comparator and evaluator
run before installation. A reentrant local mutation changes the public
optimistic state and the prepared comparison. A newly registered index can
join the publication without rerunning callbacks that already executed.
Custom indexes that own lookup state outside the built-in storage need to
participate in preparation to keep retained handles coherent.

## Root write accepted during facade preparation

The applied-settlement and coherent publication laws require accepted
transactions to apply in commit order. A facade index callback invoked
during a held graph application can accept an independent root sync
transaction through the core sync boundary. The later transaction's receipt
and event remain due after the older graph result publishes. The comparison
accepts a shared event batch if its order and callback-time rows preserve
that relationship.

Node and Chromium each reached five generated histories on the old code.
The older applied receipt fulfilled and the independent acceptance
fulfilled. The independent application remained pending. Its row and event
never arrived. The failure was at the independent publication checkpoint.
Core now detaches only the selected accepted prefix. An independent
transaction accepted by a callback stays queued for the next drain.

The regular Node property reaches five constructions in both its fixed
and random campaigns. Twelve selected Node checks and four Chromium
histories passed, including the existing independent open-snapshot control.
Restoring the queue replacement reproduced the missing row, receipt and
event in both environments. The gap CLI also rejected an overlay that
discards the newly accepted suffix while preserving open transactions.

The integrated Node selection passed 1,481 checks and reproduced the 20
expected private-preparation failures. Chromium passed 80 histories and
reproduced those 20 failures and the four wrapper failures. Scoped
TypeScript, formatting, oracle lint and the diff check passed. The whole
worktree's production-size comparison against its merge base measured
+4,502 gzip bytes for the DB package and +3,214 for the app scenario. This
comparison includes the preceding cluster changes.

### Queue reentry observation review

The accepted-prefix comparison now reads the independent key inside its
insert callback. Each applied receipt continuation records the complete
graph rows and facade change messages it can see. The independent receipt
also records its own root event and row. A clean trace passed at value 5.
Four separately altered traces failed at the independent publication
checkpoint. They hid the independent key from its subscriber, omitted a
facade callback, advanced the graph receipt before the facade callback,
or advanced the independent receipt before its root event.

The coherent publication law also holds when a facade index starts a new
persisting transaction on the root during preparation. The history starts
a nonoptimistic mutation and reads root and facade rows while its mutation
function remains pending. The accepted receipt must stay pending with the
prior public snapshot. The mutation function's settlement releases the
complete graph result and the receipt.

Node and Chromium sampled five histories per schedule at seed 20261124.
The same judgment rejected all ten on stock application code. At value 5
in immediate preparation, the root still read zero and the facades already
read five while the applied receipt stayed pending. The held case instead
published all four Collections and fulfilled the receipt during the new
persistence hold. Six neighboring Node checks and two Chromium witnesses
passed. This comparison uses a bounded root mutation over one key, a
controlled wrapping sync, and three changed facades.

The repair rechecks root application eligibility after facade preparation
and discards the attempt if the new root transaction still persists. The
graph changes remain pending for the next drain. Both schedules now run in
the held-root property's fixed and random campaigns, each reaching five
constructions per schedule. The focused Node selection passed 57 checks.
Chromium passed 19 receiving witnesses including pre-acceptance abort,
cleanup, independent open snapshot, and independent accepted root write
controls. A temporary bundle that skips the eligibility recheck rejected
five immediate and five held histories on each host. Ten neighboring
histories passed per host. Reentry from the root's own index callback and
snapshot transactions have their own preparation and eligibility cuts.

### Publication identity and cancellation

The sync publication identity now belongs solely to `begin()`. The
live-query builder supplies an opaque object for that identity. An actual
commit signal controls cancellation and can be shared between independent
transactions. A wrapping sync preserves the same begin identity while it
copies options or buffers a transaction.

Node and Chromium each reached five immediate and five delayed histories
that send the same live signal to the independent and graph commits. On
the earlier signal fallback, the independent commit published the graph's
facade changes. With explicit identity alone, its callback sees the prior
facade rows and the graph commit publishes its complete result later.
Restoring the fallback in a temporary bundle reproduced the earlier result
on both hosts. The delayed abort control preserves the identity while
aborting the actual commit. It rejects both receipt stages with
`AbortError`, then applies a coherent next result. It passed before
and after the repair on both hosts.

The rank-only layout wrapper now forwards the identity explicitly. Its
observer still sees one layout notification with the new order, unchanged
row values, and stable facades. The unsupported wrapper that omits the
identity remains a migration witness. The gap CLI rejected three selected
changes at seed 20261124. They drop the explicit identity, omit the abort
check, or keep facade state after the root loses application eligibility.

### Private preparation review

The retained-base and index comparisons now include the active index's
own preparation callback, root subscribers, crash callbacks, and
settlement. A new history changes the indexed field through an independently
authored optimistic transaction. Node and Chromium each reproduced the
25 expected failures across these five histories. The sibling failure
history establishes reach from earlier index callbacks before a later
index throws. Public exposure of proposed rows no longer establishes
reach.

The root's own index can start a persisting root mutation after related
facade preparation. Node and Chromium each reproduced five immediate
and five held histories. The mutation captures the proposed root row.
The graph then applies while that mutation function is still pending.
The comparison checks both mutation authorship and the visibility and
receipt stages of the graph result. This path needs private preparation of
root rows and indexes too.

A prepared application must install related row and index changes before
delivering callbacks. Keep retained Collection bases and index receivers
on their published storage during preparation. Reconcile independently
authored optimistic index changes and any registry additions before the
installation cut. Custom index participation needs an isolated candidate
and a way to separate a reentrant callback from restaging its storage.
The built-in BTree shares comparator groups across tree nodes and exact
lookup, so a private version needs sparse group membership updates as well
as private tree edits. Preserve the ordinary source truncate callback cut
when giving graph replacements a preparation path.

The integrated Node selection passed 1,494 checks and reproduced 35
expected private-preparation failures. Chromium passed 87 histories and
reproduced the same 35 failures. The whole worktree measured +4,544 gzip
bytes for the DB package and +3,231 for the app against the merge base.
The previous worktree build measured +4,502 and +3,214 respectively.

Two additional histories start the nonoptimistic root mutation from the
root's own index. Node and Chromium each reproduced five immediate and five
held failures at the same persistence observation. At value 5 both schedules
published all four Collections while the new transaction still persisted.
The mutation's original row also saw value 5 while the prior root row had
value 0. The facade-index schedules and the cleanup and open-snapshot
neighbors passed. The root-index cases remain guarded known defects.

### Index and rollback storage

The BTree Map oracle forks a tree with 64 original keys. It compares the
published and draft trees with separate sorted Maps. The draft inserts
interleaved keys or deletes original keys, while the original overwrites
its own rows. Both versions then receive generated commands. The first
comparison rejects sharing the mutable live tree. The production fork
now copies edited nodes only and preserves payload references.

The ordinary queued-index oracle compares the retained index's exact
membership and order in the same callbacks that observe the Collection
base. On the previous BasicIndex and BTreeIndex implementations a
replacement comparison could throw after removing the old membership.
The Collection base had been restored, but the retained index had lost
the key. Both indexes now calculate the new order before editing their
live buckets. BTree uses a private tree version for structural edits.

A separate generated index history inserts an independent key from a
comparator during a replacement. Installing the first prepared order
omitted or misordered the nested key. Both indexes now plan against the
latest installed index version after that nested write. The comparator
still supplies a stable numeric order. The history exercises one
disjoint nested insert in each index type.

The facade rollback owner generates publish and rollback outcomes for
one touched key in a larger existing facade. It observes the resulting
authoritative base and counts unrelated prior rows visited during the
flush. The old implementation read the whole facade in both outcomes.
Rollback now records the prior projected value of each affected key.

At seed 20261125 the targeted gap CLI passed all three baselines and
rejected six deliberate changes. These share the draft root, remove the
prior index order or membership before a comparison succeeds, install
order computed before a nested write, or restore the full-facade scan.
The entire worktree measured +4,956 gzip bytes for the DB package and
+3,231 for the app scenario against the merge base.

The graph still needs one preparation and installation boundary across
the root and all its affected facades. Existing callbacks can read the
proposed Collection rows or an earlier facade's index before the graph
publishes. The storage changes above apply to an individual index
replacement and to facade rollback. They leave the group-level
private-preparation cases open.

### Group preparation and application

Coherent publication keeps the installed base and index handles on the
previous snapshot while the live-query root and affected facades prepare.
The prepared application rechecks eligibility, installs every participant
without running comparisons, and then publishes callbacks and applied
receipts. A single changed facade uses the same preparation through its
own accepted transaction and applied receipt.

The 35 previously guarded histories now run through the ordinary Includes
campaigns. They compare optimistic mutation authorship, reentrant
persistence, newly registered indexes, base and index reads, and receipts.
The review added immediate and delayed cancellation during preparation, a
conflicting independent root snapshot, a Collection comparator, an
instance-bound index method, a standalone facade index failure, and graph
snapshots behind persistence. It also checks delivery of an independent
optimistic rollback while a graph snapshot waits. Each failure reproduced
on the unchanged branch before its repair.

The prepared point-write comparison visits sorted and exact membership
before and after installation. At group width 16, the earlier draft
visited 30 unrelated memberships for a same-value replacement. The native
control visited zero. Sparse point edits now pass the comparison over width
16 through 96 during both preparation and installation. An unchanged
BasicIndex order needs no array copies.

The integrated Node selection passed 2,105 checks. Chromium passed 267
receiving histories across Includes, queued answers, and replay. The replay
registry passed all 125 checks. At seed 20261125, the selected gap CLI
rejected nine deliberate regressions with zero gaps in that run.

The maintainer chose registration as the boundary for custom indexes.
The root and facade reject a direct BaseIndex subclass without private
preparation before building it or publishing metadata or `index:added`.
Both accept a custom index that supplies a draft. An ordinary source
Collection accepts the original index. The five cases continue through a
source update and observe the resulting graph and index membership.
Node and Chromium rejected the previous application-time behavior at
registration. The revised Node selection passed 1,250 checks, and Chromium
passed 140 histories. The gap CLI rejected restoring application-time
failure with zero gaps in that targeted run.

## November 30 review follow-up

The follow-up keeps the existing coherent publication, replay authority,
index preparation and receipt laws. The generated histories reproduced the
following failures on the published branch before the repairs.

| Law and checkpoint | RED and GREEN evidence |
| --- | --- |
| A root or child-only result waits for every affected facade. A later index can start an already-authored mutation on an earlier facade. | Node rejected four histories and Chromium rejected both receiving histories at the held application cut. The controls kept the mutation pending. A final eligibility read over every facade and a resumed hold keep the receipts and rows pending until release. Removing the final read restores all four Node failures. |
| The settled layout reflects the full accepted batch. An intermediate value change can cancel while the final row position moves. | Two Node histories and one Chromium history saw stale observer order with the correct base order. The final key comparison now observes order input changes across offers. Restoring the old per-offer comparison fails both Node campaigns while the same-order control passes. |
| Cleanup retires facade ownership even when an index calls it during rollback. | Six Node comparisons retained a cleaned-up facade or pending output. Clearing both paths passes while the preparation-time controls remain green. Removing either cleanup check reproduces the rollback failure. |
| A replaced ordered read cannot set the next cursor or report a late error. | The generated custom BTree range read either returns or throws after a same-run truncate. Node and Chromium saw an obsolete cursor or error. The repaired loader passed both receiving modes, and restoring the old loader rejected the same two modes while the current-read control passed. |
| Installed built-in source indexes agree with the restored source after a batch fails. | Node rejected ten comparisons and Chromium rejected four, covering both registration orders and a later failed row in one index. Staging the built-in updates passed 70 Node checks and 14 Chromium histories. The separately accepted ordinary source write still applies with its own receipt. |
| A prepared custom index has working draft storage and a receiver initialized by its constructor. | Node rejected twelve comparisons and Chromium rejected six for an incomplete hook pair or a cold inherited private method. Paired hooks and direct preparation plans remain valid. The repair passed 66 Node and 22 Chromium checks. |
| An index callback can repeat an exact no-op without invalidating an outer write. A BTree fork retains its contents while the original comparison continues. | The index campaigns rejected six bounded repeated-write comparisons, then passed 46 tests. The BTree campaign rejected fourteen comparator-time forks across insert, overwrite and delete, then passed 32 tests including measured split and merge reach. |

The same owners now compare exact facade event keys and previous values,
attached observer order at core commit return, pending rows during a hold,
receipt reaction order, and complete receiving snapshots. Replay and Query DB
histories compare obsolete errors during held replacement, completed sibling
ownership, and intermediate publication. The preload receiver compares the
original caller's rejection by identity and reports every host rejection
observed at that checkpoint.

The built-in source repair keeps the legacy custom source write entry points.
The BTree fork and adapter work observations measure their stated local
structures. Node and Chromium runs establish the named receiving histories.

The later review and CI checks exercised four more boundaries.

| Law and checkpoint | RED and GREEN evidence |
| --- | --- |
| Admission follows the indexed replacement verdict when the raw truncate listener forwards the earlier acquisition's signal. | Both listener orders, replacement forms and index outcomes exposed premature acceptance in Node and Chromium. Sixteen scenarios reach five histories in each fixed and random Node campaign. The repaired receiver passed 55 Node and 23 Chromium checks. Restoring early admission rejected 23 checks. Dropping the queued replacement from the admission projection rejected four independent-write controls. |
| A source index registered during another index's comparison starts from published rows and joins the same successful application. | The ordinary receiver reproduced the mismatch across both built-in roles, immediate and held writes, and raw truncate. The repaired owner passed 119 Node and 36 Chromium checks. Building from proposed rows and skipping the late install each fail at their own comparison. Legacy source methods retain their ordinary callbacks. |
| A malformed facade installer cannot publish group success. | The existing facade queue owner failed 12 Node and six Chromium cases before repair. The integrated Includes selection passed 1,025 Node tests and 37 Chromium histories. Swallowing the original failure fails the first cut. Leaving delivery deferred after a child-only failure fails the next independent write. The root's prior base remains visible during its crash callback. The contract requires custom installation to adopt prepared storage without throwing. |
| A commit that applies synchronously reports successful application even when its subscriber restarts the Collection. | The existing retained-state oracle and restart controls rejected eight cases in CI and locally. Returning the recorded application result passed 147 focused tests, including queued membership controls. |

### Ordered layout, index preparation, and receiving checkpoints

The held-root owner now compares each held commit return. Separate delete
and reinsert offers reproduce stale observer order on both hosts, with and
without a facade and through direct and wrapped sync. The settled result
reports a layout change when the row keeps its value but moves. Keeping its
position stays silent, including beside a `NaN` key in the unchanged
order. Node passed 435 focused checks and Chromium passed 15. The two
deliberate regressions failed a scoped gap CLI run with zero gaps.

The retained BasicIndex and its draft keep separate order arrays when either
side changes order. Built-in drafts reuse the comparator resolved at
registration. Both failures reproduced before repair in Node and Chromium.
The index owners also observe BTree forks after a sibling shift and exact
membership during the independent insert callback. After the repair, 207
selected Node tests and 48 Chromium histories passed. Each restored fault
failed its own comparison.

The prepared point-write property compares BasicIndex and BTreeIndex with a
native point write. At group width 16, a BasicIndex replacement visited 15
unrelated keys during preparation before the repair. The native control
visited zero. The sparse bucket edits passed all 41 checks. Restoring a
full copy reproduced ten work failures with the row and index snapshots
still correct.

The receiving checks read graph data in each armed comparison and facade
callback. They compare rows and window options during promise fulfillment.
The Query DB checker accepts either callback order within a publication and
rejects movement back to an earlier publication. The two receipt checkpoints
also serve different callers. Query DB uses application start to retain the
ownership that a reentrant callback sees, and core uses successful application
to return `true` after a subscriber restarts the Collection. The Query DB
package build and the receiving handler type comparison pass with both
checkpoints in place.

### Ordinary source and facade callback publication

An index comparator can author an optimistic mutation before the source
batch finishes. With an existing built-in index, the ordinary source
oracle observes the mutation's original row, the source base, every
installed index, and subscriber events. It crosses immediate application,
an existing persistence hold, and raw truncate. The raw callback still sees
the synchronous base clear and its metadata, and index preparation then
reads the last published rows. A new persistence hold delays an ordinary
batch. A raw truncate keeps its existing bypass. The comparison rejected
early visibility on main and on the previous branch head. After the
repair, the selected Node and Chromium campaigns passed 1,502 and 114
checks. The scoped gap CLI rejected three deliberate regressions.

The maintainer chose the last published rows for a built-in index
registered in the raw truncate callback. The raw Collection base still
shows the temporary clear. Generated Node and Chromium histories capture
the registration return, the base and its metadata inside the raw
callback, and a later comparator-authored mutation. On the unchanged
code, the new index returned empty and the later publication could
expose proposed rows alongside incomplete indexes.
The callback can also start cleanup or reload. Either action retires
the registration view immediately. The two paths still settle the
accepted replacement according to their existing laws. The final
selection passed 920 Node checks and 130 Chromium histories. The gap
CLI rejected all five selected deliberate regressions with zero gaps.

An early optimistic transaction can still be visible when an ordinary
truncate registers its first built-in index. The source comparator owner
publishes an edit, deletion and insertion on disjoint keys and leaves the
transaction persisting through the raw callback. Twelve constructed cases
cross both built-in index roles, the later comparator mutation and the
comparison verdict. Each reached five histories in each Node campaign.
All twelve also passed in Chromium on unchanged production at `e129a9bfc`.
Returning only the prior authoritative rows kept all 52 earlier scenarios
green. The new histories rejected that mutation at index registration
return in both hosts. The wrong order and the wrong exact membership each
failed independently when supplied alone to the same comparison.

The registration view now ends when the old sync callbacks lose authority.
Cleanup invokes the retired adapter with that view already closed, and
reload does the same for its first health callback. Both observations
failed on `e129a9bfc` in Node and Chromium. The focused repair selection
passed 782 Node checks and 16 Chromium histories. The raw callback histories
also compare cleared prior row metadata, private proposed row metadata,
and intact Collection metadata. Skipping the prior row metadata clear
passed the earlier comparison and failed all 36 truncate histories in
both hosts after this addition. The targeted gap CLI rejected both the
late view retirement and the missing metadata clear.

The facade queue histories now run a healthy child-only write after an
earlier standalone receipt rejects. They cover immediate, held, optimistic
and grouped output, plus the same-facade and dependent-root controls. The
failed write keeps its original rejection. The healthy facade can advance
once its own conditions allow it. An optimistic row moves directly to
the source row. Node passed 27 focused checks and Chromium passed nine.
Five deliberate changes each failed their intended comparisons.

An immediately applicable standalone facade can throw before returning an
applied receipt. That exception left its deltas pending on `e129a9bfc`.
The new histories compare a healthy suffix, a group that requires the
failed facade, and a second rejected write followed by a healthy suffix.
They failed in Node and Chromium before the corresponding repairs. The
four constructions each reached five histories per Node campaign and
passed four Chromium witnesses. All 93 adapter and rollback checks passed.
Four deliberate changes failed the comparisons for retained terminal
deltas, lost cause, retained repeated deltas, and discarded retryable
deltas.

The grouped preparation histories distinguish an immediate or held child-only
failure from a malformed installation. All five generated constructions
failed on `e129a9bfc` in Node and Chromium. An independent facade could not
apply on its own queue, a new group could touch the crashed facade, or a later
accepted root could reenter failed preparation. Each constructed history
passed five generated runs in each Node campaign after repair. Chromium passed
15 sampled receiving histories across the five constructions. Retaining the
failed hold at either terminal boundary and forgetting the failed facade's
cause each failed the shared comparison.

The grouped preparation owner now also exercises a root-bearing offer that
throws before acceptance. Coherent publication and applied sync receipts in
[the architecture](../../../packages/db/src/query/live/ARCHITECTURE.md) govern
both offers. The immediate offer throws the original cause before returning
a receipt and leaves the root ready with its previous rows. A later offer
accepts behind root persistence. Its application must reject with that
same cause, and the root crash callback must see the previous root and facade
rows. The driver also compares the absence of successful changes and repeated
preparation. The first BTree fault throws only once so a retry can otherwise
appear to succeed.

The final shared comparison ran three generated histories per construction
with seed `20261130` on Node and Chromium. With production pinned to
`91fd319066b1d3ffe2ea7220d0e46440bb1da664`, each host rejected all three new
histories at `after the later write can apply` and passed the 15 neighboring
histories. The old adapter retried the failed draft, fulfilled the later
receipt and emitted changes. The repaired adapter records the original
preparation failure before crashing the facade. All 18 histories passed in
each host. Restoring the child-only condition on failure recording again
rejected the three new histories in both hosts, with the 15 controls green.
The registered Node fixed and random campaigns also reach the construction
five times each. The gap CLI ran the Includes owner at seed `20261130`
and rejected that same authored omission. Its baseline passed 923 tests
and this selection reported zero gaps. A receipt-observing sync wrapper
receives the immediate root failure and the later dependent accepted offer.
The other constructions cover immediate and held child-only failure and
independent facade delivery. These witnesses exercise controlled core sync
rather than a particular provider's scheduling.

The combined follow-up at `91fd31906` passed 2,728 Node checks, 310 Chromium
histories, 557 built-package checks, and all 125 replay registry checks. The
two targeted gap CLI runs rejected all eight selected deliberate regressions.
Compared with `d3aec600e`, the DB bundle adds 8,503 gzip bytes and the
typical app adds 5,154. This follow-up
adds 200 DB bytes and 32 typical app bytes over `e129a9bfc`. It reuses the
existing facade failure ledger and hold cleanup for both terminal routes,
while retaining retryable deltas.

The nested child-only receiver next observes the identity of a healthy empty
facade. When its route retirement publishes, its next activation uses a new
facade. A route that returns before retirement publishes keeps its existing
facade. Forcing the terminal discard to remove the whole edge lost the
healthy route's retirement. Both Node campaigns and five Chromium histories
rejected the retained identity. Five neighboring Chromium histories also
confirmed the same identity when the route returned privately.

A buffered root offer can reach core while an older child-only hold
prepares. A facade index forwards that offer, then throws. The later root
accepts behind its own persistence and still needs the failed facade when
it applies. Its applied receipt rejects with the original cause and its
prior rows remain visible. Nine Node checks and three Chromium witnesses
passed. Clearing the newer hold at the older failure let application fulfill
and published a partial result. Both Node campaigns and all three sampled
Chromium failure histories rejected that change. The two publication and
failure ordering controls passed on both hosts.

The rollback owner constructs a healthy facade whose sync commit throws
`undefined` after the underlying commit. The flush keeps its retryable
deltas and the next flush publishes them once. The exact value alone cannot
identify a crash because a ready facade also has no crash cause. Five histories
reached the case per Node campaign. Both deliberate changes that inferred a
crash from the matching value failed the scoped gap CLI comparison.

The raw comparator owner now names both cleanup and reload call sites. The
gap CLI rejected omitting either view retirement call in addition to omitting
the retirement step itself.

The integrated check with these additions passed 2,749 Node checks and all
489 Chromium histories in the queued-answer receiving suite. The package
build, test TypeScript and oracle lint passed.

Real staged facade transactions are row-only writes. Their
readiness runs after installation. The new histories throw from the first
of two callbacks and require both facades to become ready. When only the
parent facade gets a row update and two nested facades are empty, the
standalone publication must also deliver the parent change before giving
the caller the original callback error. The repaired Node selection passed
1,147 checks and Chromium passed 57, including the corresponding controls.

A standalone facade with no registered indexes at immediate application
uses the ordinary row application path. Its comparator reads the adapter's
own order keys. A new history accepts a standalone offer while its facade
persists, registers a custom index, and then releases persistence. The
history compares the installed index on success and checks the original
cause when preparation fails. Removing preparation for queued writes fails
that comparison.
Both full Node 22 benchmark comparisons with the eligibility check passed.
The recent-comments write geomeans were +1.5% and +19.4% against main.
One unoptimized control in the same experiment reproduced the CI gate
failure at +31.1%.

## Independent follow-up review after `f09b43c37`

The [forty-item evaluation](2026-11-30-queued-answer-review-evaluation.json)
keeps technical validity, action, and lasting value separate. It accounts for
27 repairs, seven existing-contract resolutions, three duplicates, and three
nonblocking investigation ideas. Those counts describe the original review;
they do not include the later counterexamples below or establish PR readiness.

The follow-up keeps the accepted publication, membership, settlement and
cleanup laws. In particular, it adds no admission rule for a direct index
`update()` whose key is absent. Its conditional comparison accepts unchanged
rejection, unchanged no-op, or coherent insertion. Every choice must preserve
unaffected rows and agree on key count, exact membership and relational domains.
The old implementation returned an insertion while incorrectly removing another
row's domain support. Both hosts reject that result and accept each coherent
alternative.

### What the original green instruments missed

The index owner previously made its reentrant outer write an update. The
expanded grammar also makes it an add, remove or build, varies comparison
cuts, and continues through retired values. Identical same-key nested adds and
removes distinguish necessary late membership guards from redundant code.
Equal Date, binary and Temporal values and signed zero distinguish a logical
no-op from a version change that repeatedly invalidates an outer comparison.
Numeric `NaN` keys distinguish Map ownership from strict representative-key
equality. Prepared histories read retained handles inside comparisons and at
early installation, drain and reuse cuts; a transient change restored before
return cannot disappear from the comparison.

Read histories compare complete range membership and later cursor positions.
A concurrent read need not choose one invented snapshot policy: keys matching
throughout the authored change cannot disappear. The shared checker rejects an
empty range that its earlier admission-only comparison accepted. Work checks
instrument the receiving Map draft and subscription paths when their work is
material; counting only the caller missed the extra work.

The callback owners previously lacked filtered consumers and conflated reload
with cleanup. A nested change can leave the final rows correct while a later
filtered subscriber misses a departure or receives a duplicate arrival. The
repair uses the subscription's existing published rows for filter classification
and deletion payloads. It preserves the raw update's authored before-image.
Within a deferred batch, only the first change for a key needs that subscription
hint; later changes follow the batch's causal sequence. Cleanup invalidates the
unfinished publication, while a reload that keeps the applied rows does not.

The optimistic owner now observes both built-in indexes after every action and
at callback cuts. It also crosses transactions touching multiple Collections,
raw truncate rollback, ordinary index callbacks that commit source rows, and a
fresh persistence hold. These histories exposed stale local attribution,
suppressed rollback delivery, partial source before-images, publication before
an ordinary optimistic index finished, and a stale before-image after a rollback
had already published. Completing before-images per key and retaining the existing
drain guard through index maintenance enforces the same row-table law. Advancing
waiting before-images follows actual publication, including rollback.

A receiving Includes history forwards an already offered root write from a
manual facade edit's index callback. Releasing the index guard must wake related
application waiters even when the facade has no local source queue. Otherwise
acceptance fulfills but the coherent root application remains pending. The
successful, delayed-forward and throwing-callback controls distinguish waiting
from lost work and preserve the transaction's documented rollback behavior.

Cleanup and restart histories also reach a new sync run started from the final
`cleaned-up` status callback while the old graph is still unwinding. The old
running flag cannot consume that new run's scheduled work. The builder hands
work to the current generation after clearing the old running flag. Held adapter
cleanup and nested cleanup controls check the distinct cleanup boundaries.

### Bounded evidence before final integration

Each production repair first failed the extended shared comparison in Node and
Chromium. Restoring the corresponding old behavior then rejected the same family
while passing its neighboring controls. Setup failures, provisional runs and
model corrections are retained separately; they are not defect rejections.

- The index selection passed 2,743 Node checks and 619 checked-in Chromium
  witnesses. Its absence family additionally accepts synthetic coherent no-op,
  rejection and insertion observations, and actual no-op/rejection alternatives
  pass on both hosts.
- The publication selection passed 3,402 neighboring Node checks. The shared
  receivers passed 476 callback histories and 12 deferred-causal histories per
  host. Six independent changes were rejected in both hosts: filtered membership,
  reload fencing, cleanup invalidation, stale parent restoration, graph restart
  handoff and repeated same-key filter hints.
- The state/source selection passed 2,992 neighboring Node checks, 145 tracked
  Chromium witnesses and 22 persisted optimistic receivers. All 38 source-boundary
  constructions passed in both hosts. The original implementation and four
  incomplete repairs are rejected separately by those same comparisons.
- The facade notification receiver passed 14 registered Node checks and four
  Chromium witnesses. Twelve direct shared histories per host cover forwarding
  timing, callback return or throw, and values. Restoring the local-queue-only
  resumption condition rejects three inside-index histories per host and passes
  nine controls.
- The real Query DB applied-subset receiver passed its 49-check Node owner and
  four Chromium constructions. An early load settlement is rejected while an
  unrelated real mutation still holds source application, for empty and nonempty
  answers and direct loads and ordered windows. Each construction reaches its
  state five times in both Node campaigns. Its guarded seed/path replay passes
  with the repair and rejects the early-settlement change.

These selections overlap; their counts are not summed. The exact final source
manifest, broader gap results, final host checks and code weight are recorded
with the integration result. The preceding numbers establish their named
histories and checkpoints, not all possible JavaScript callbacks, providers or
scheduling choices.

### Follow-up finding reconciliation

The original forty-item denominator remains unchanged. The later findings below
have separate identities; related observations do not count as additional
repairs of an original item.

| Finding | Disposition and distinguishing evidence |
| --- | --- |
| RAW-T03 | Repaired stale source before-images after a comparator publishes an optimistic peer. Pre-edit Node had eight violations and ten controls; Chromium had four violations and 64 controls. Restoring the old before-image rule rejects the callback-time index comparison. |
| PUB02/PUB03 and PR-PUB-F01..F07 | Repaired observer restart and consumer convergence. Their five cleanup/restart and two nested-optimism inputs remain distinct histories under shared laws. |
| PUB-04 | Refuted the reported unfiltered downstream-loss case. Its stronger downstream observation and bound corruption remain; this was an oracle improvement without a production repair. Raw before-images need not equal each listener's last delivered row. |
| STATE-ATTR01 | Repaired stale local attribution after a failed optimistic mutation. This is separate from the earlier M273 event-suppression defect. |
| ST01/ST04 | Repaired filtered membership after nested writes and eager delivery across a reload that keeps applied rows. The filtered and reload omissions are rejected separately. |
| ST02 | Repaired sparse source before-images and source application during unfinished ordinary optimistic index maintenance. Separate incomplete repairs reject eight and 20 of the 38 shared histories per host. |
| ST03 | Repaired an already-published rollback's before-image surviving a fresh persistence hold. Omitting the refresh rejects four of the 38 shared histories per host; the no-new-hold neighbor still permits coalescence. |
| ST05 | Removed a regression introduced by an interim publication repair. It is not a defect attributed to the reviewed parent. The existing 62-check optimistic raw-history selection passes. |
| ST06-A/ST06-B | A was a duplicate-cleanup fixture error, corrected before product evaluation. B was lost graph work in a restarted sync run; its corrected shared pre-edit comparison fails eight histories and passes 468 controls per host. |
| ST07 | Repaired filtered same-key causal transitions in a deferred batch. Pre-edit comparison rejects five of 12 shared histories per host; the repaired comparison passes all 12. |
| ST08 | Repaired missing notification of a related root after ordinary facade index work. This is distinct from ST02's index-resumption variant and has its own accepted-root receiving history. |
| IDX-G01/G02 | Repaired recorder fidelity: corrupted index-build results previously threw outside the comparison. Each now produces 12 named valid-operation violations rather than comparison kill credit for a raw exception. |
| IDX-07 and equivalent-value updates | Repaired comparator progress for repeated unchanged membership operations, then for equal Date/binary/Temporal/signed-zero updates. Their separate pre-edit results are 68 Node/32 Chromium and 128 Node/64 Chromium violations. Date-to-number still changes the relational domain. |
| BTree NaN representative | Repaired retirement by SameValueZero key equality. Returned keys and count had been correct while the comparator received a retired exact value. Restoring strict equality rejects 16 shared histories per host. |
| Range completeness and later prefix comparisons | Strengthened the existing comparisons and reached later tree traversal. Empty or missing-common-key results now reject; the callback-changed row retains its scheduling freedom. Neither change establishes a new production defect or a whole-read snapshot policy. |
| Old membership, absent update and removal expression | Keep these separate: contradictory existing old membership rejects, absent-update admission retains its three coherent alternatives, and an expression failure during removal preserves installed membership. |

The original review archive contains 40 unique items, with all 40 recorded raw
hashes matching. The three unresolved ideas are conditional cleanup failure,
longer failure sequences, and broader retired-callback metadata schedules. None
is recorded as an established product defect. The recorded generated domains
remain bounded; those ideas do not supply unmeasured coverage.

Integration is a separate gate. The older full browser run recorded 1,657 passes
and two later-mutation cause mismatches. Independent review traced the latter to
the pre-existing `Transaction.mutate` aggregation contract: when callback and
restoration both fail, its `AggregateError` preserves the original cause and a
separate restoration diagnostic. Exact top-level identity at that later mutation
is therefore not the earlier applied receipt's original-cause law. The narrow
recorder repair and its wrong-cause controls require fresh receiving results;
the older run is not a green browser gate.

The historical adapter inventory still has ten unclosed variants and four
synchronous-loop timeouts after 55 additional comparison kills. The state
comparison `M259` remains an unapproved equivalence candidate. Historical index
inventories also retain their original outcomes until stable function, operator
and anchor keys match the final campaign. Neither a framework case packet nor a
coverage-map entry closes a gap. Final integration must report these separately
from semantic kills and from the bounded repair selections above.

### Direct update compatibility found by broader verification

The ordinary index compatibility suite found two real regressions in the
follow-up. A direct update whose new-row expression throws must remove its old
membership before reporting the error. The compatibility expectations in
`8ee783d7ae` and the existing non-atomic direct-update contract already require
that behavior. Private graph preparation has a different boundary: a failed
draft must leave the installed index unchanged.

The earlier diagnostic oracle did generate new-expression failures, but its
reference rule incorrectly inferred direct-update atomicity. Its focused command
also omitted the ordinary compatibility suite. This was a wrong authority claim,
not merely a missing generated history. The corrected owner retains the existing
property ID and 40-history run budget, distinguishes direct writes from private
preparation, and varies successful/failing extraction, peer count, and shared or
distinct exact values. Every path compares exact membership, count, traversal,
relational-domain admission, and a legal continuation.

Before the production correction, Node recorded 39 failures and 365 passes;
Chromium recorded 18 direct-new-expression violations and 90 controls. The
repair catches only new-row evaluation, removes valid prior membership, then
reports the existing error and cause. Old-row extraction remains outside that
catch. Both original compatibility assertions remain unchanged. A separate
failed-removal assertion expected count zero while retaining the same key in
equality lookup. Its count now follows the existing warn-and-skip contract and
the keyed-count law, with an independent wrong-count calibration.

The full index and ordinary short-circuit selection passes 3,047 Node checks.
The shared read/domain/diagnostic Chromium selection passes 404. A separate
108-history comparison passes in each host; omitting new-expression retirement
rejects 18 and passes 90 controls, while restoring the broad old-expression
fallback rejects 36 and passes 72 controls. These are separate wrong designs:
the compatibility repair does not introduce generic direct-update atomicity or
change absent-key admission.

The replay inventory also incorrectly named the applied-subset helper as the
literal property registrar. Its optional source override is removed, preserving
the actual `ownership-settlement.oracle.test.ts` registrar, property ID, histories
and receiving path. The registry check must run again on the final integration
snapshot.
