# Issue #2602: a throwing change subscriber is reported uncaught

This is the evaluation record for the throwing-subscriber change. The
base revision is `3d1dc8f19` (`origin/main`, after #2591); the reviewed
head is the branch's tip, which first adds this report. Historical
entries are append-only; earlier sections describe the intermediate
states and keep their claims.

## Law, authority and limits

A change subscriber only listens, so like a DOM `EventTarget` listener
its throw changes nothing for anyone else (decision by Kyle Mathews
(GitHub KyleAMathews), 2026-12-16, issue #2602): every other subscriber
still receives each batch the publication model predicts, the writer's
sync `commit()`, `reload()`, and the Collection status are unaffected,
and each throw is reported uncaught exactly once. This replaces the
retired contract in which `commit()` rejected with the first listener
error after the publication graph drained.

The law covers the delivery sites of a Collection's publication: the
core `publishEvents`/`emitEmptyReadyEvent` loops, a pooled view's
partition delivery and reload reconciliation (including its queued
`waiting` drain), the observer's `flushPublications` dispatch (outside
its subscribe setup, whose bootstrap throws still rethrow to the
subscribing caller), and a direct subscription's truncate replay
replacement (`releaseSnapshot`). A snapshot request's own publication
(`requestSnapshot`) still rethrows to the requesting caller: that is
the demand path's failure signal (the ordered loader marks its request
failed and releases its lease), not a writer publication. Ready effects
(`onFirstReady`) still rethrow through the caller, as before; a
`status:change` listener throw is reported uncaught, as before.

Limit of the whole account: framework schedules are not established;
the core receiving paths are controlled.

## Experiments and evidence

All commands ran from `packages/db` with `--coverage.enabled=false`
unless noted. The changed production files are
`src/collection/changes.ts`, `src/collection/subscription.ts`,
`src/live-query-observer.ts`, `src/scheduler.ts`,
`src/utils/callbacks.ts`, and `src/query/pooled-live-query.ts`.

### Core law

- **Reach.** `subscription-lifecycle.throwing-subscriber`: one throwing
  direct subscriber before the recording subscriber, crossed with the
  exact thrown value (`Error` or falsy) and a key filter. Declared
  states `throwing-subscriber-batch` and `throwing-subscriber-empty-ready`
  are entered by constructed histories in every campaign; the campaigns'
  reach censuses print them. The throwing dimension of the pooled
  failure oracle (`throwing-change-listener-batch`) is entered 5/5
  constructed bases in every campaign.
- **RED** (base `3d1dc8f19` / `27bb252f9`): the new publication
  properties failed with the listener error reaching the writer (all
  pre-existing properties green); the pooled oracle failed 17 of 23 the
  same way. The Opus reviewer independently reproduced the RED on the
  base versions of the four production files (92 tests failing across
  six files).
- **GREEN**: the publication oracle (186 tests), the pooled oracles
  (59), the pooled failure oracle (36), the change-event oracle, the
  transaction-ownership oracle, the observer-history oracle, the
  reentrancy oracle (394) and the offline settlement oracle (416) all
  pass; five consecutive runs each stayed green for the publication and
  pooled oracles.
- **Mutants** (each applied alone, then reverted): delivery stopping at
  the throw; a silent swallow; the original pooled rethrow; the pooled
  double-report; the observer first-error-only rethrow; the reconcile
  loop without per-subscriber catches; the reconcile swallow; the
  waiting-drain without catches; `emitEmptyReadyEvent` rethrowing; the
  layout-only loop stopping at the first throw. Each fails its owner at
  the batch, uncaught-report, row, or `production error` checkpoint.
  The Opus reviewer independently killed six further mutants, including
  the release-path and drain variants.
- **Production weight.** `pnpm size:compare` reports `@tanstack/db` at
  −47 raw and −29 brotli bytes against the merge-base; the typical app
  scenario shrank by 143 raw bytes.

### Review findings (2026-12-16, three families)

Three independent reviews (OpenAI GPT-6.1-Sol, Google Gemini 4 Neon,
Anthropic Opus 5.5) produced 23 findings; the ledger below records every
one with its disposition. The decisive items:

1. **The reload reconcile delivered out of order** (all reviewers;
   reproduced through the real pooled path): `waiting` was cleared
   before its drain, so a listener's write during the drain overtook
   queued deliveries and left a healthy subscriber holding a ghost row.
   Fixed by draining while the queue stays open; the pooled failure
   oracle gained a change-listener write-during-drain dimension
   (`reload-drain-write`), RED on the defect, GREEN after, and the
   rethrow mutant fails it.
2. **The observer lost every throw after the first** (all reviewers;
   probes): `flushPublications` kept only the first failure. Now each
   listener's throw is reported uncaught per listener; the
   observer-history grammar gained a second throwing listener and a
   thrown-`undefined` dimension, RED then GREEN.
3. **`releaseSnapshot` rethrew to its caller** (Gemini, probe): the
   truncate replay replacement now reports the subscriber's throw
   uncaught, and a differential fixed history covers the release against
   a reference subscription. The same review's `requestSnapshot` claim
   is refuted: a snapshot request's publication throw is the demand
   path's own failure signal, owned by the ordered loader's tests (a
   loader marks its request failed and releases its lease); it is not a
   writer publication, so it keeps its synchronous rethrow. The history
   records the differential: one call - the snapshot request - reaches
   its caller; every other call reports uncaught once.
4. **The layout fixed history was a unit test in an oracle file** (all
   reviewers): replaced by the generated
   `subscription-lifecycle.throwing-layout` property with a computed
   frozen-membership model over the mutation grammar, including the
   discovered channel distinction (a raw layout listener unsubscribed
   mid-batch still receives that batch; a change subscription is
   silent).
5. **Coverage losses from the removed unit tests** (all reviewers):
   the accidentally deleted mutation-rejection test was restored
   unchanged; the ready-callback truncate contract keeps its surviving
   rethrow law through a throwing-callback twin enumeration; the
   three cross-adapter witnesses (LocalStorage durable receipt, query-db
   ownership retention, bucket-facade sibling delivery) are recorded as
   open limits with their owners, with production probed correct.
6. **Process gaps** (all reviewers): the layout reach for
   `emitEmptyReadyEvent`, reconcile-delivery states, a dropped-report
   calibration, unconditional capture restores on failed histories, the
   decided-authority citation format, and stale comments were all
   closed.

### CodeRabbit round (PR #2607, 2026-12-16)

Fourteen inline findings and one architecture note, evaluated the same
way. The majors: a duplicate `calibrations` key in the pooled failure
oracle silently replaced its array (merged; the dropped-report
calibration now runs), two uncaught-capture restores that a failed
setup or model assertion could skip (both restructured so the restore
runs in `finally` over the whole protected scope), and the
parked-receipt cell of the removed truncate test (restored: the
ready-truncate throwing twins now park an earlier sync receipt behind
the prior optimistic request and require the truncate to settle it, with
`onFirstReady` rethrowing and the `status:change` listener's throw
reported uncaught). The minors closed: the reload witness now snapshots
its counters so the reload's own delivery is required; the replay
differential compares batch rows, not just counts; the empty-ready
reach counts the restart's empty batch itself; the observer history
distinguishes a thrown `undefined` from normal completion and cleans up
before a failing report comparison; and the coverage map's retired
pooled defect and outer-write claims are updated to the closed law. The
architecture note (uncaught reports escape the writer's containment to
the host's) is the accepted design itself - the issue's decision; the
observer and ready-callback setup paths still rethrow to their callers.
The gap check's source list gained `subscription.ts` and
`live-query-observer.ts` (above). The one nitpick - the query-db
refetch fixed procedure asserting its own subscriber-error checks
instead of routing them through the shared comparison - is
confirmed-open with the refetch owner (a heavy lift; recorded as an
open limit).

### Second CodeRabbit round (PR #2607, 2026-12-16)

Three findings. The first - a second seed failure during one setup was
silently dropped by the first-only `seedFailure` holder - is closed: the
first still rethrows to its owning `subscribe()` call, and a later one,
whose caller cannot receive it, is reported uncaught. The second - an
explicit bootstrap flag on `emit` instead of the setup depth, so only
seed publications rethrow and an ordinary write queued during another
listener's setup reports uncaught - is a design refinement, not a
defect: no tested path distinguishes the two (the setup-depth rule gives
the same caller the same error on every owned history), and changing it
re-routes errors in an untested corner; recorded for the maintainer
with the pooled/observer owners. The third - the fixed reload and
replay-release histories assert through dedicated differential runners -
is the rubric's differential-law category: each compares the healthy
subscriber's batches and rows against a reference live-query Collection
(the second formulation), which the unit-test ratchet's no-new-tests
rule also forces, since moving them to ordinary example tests is not
permitted.

### Third CodeRabbit round (PR #2607, 2026-12-16)

Three findings. The architecture finding - a late subscriber's initial
callback could write to the source, and an existing listener's throw on
that ordinary update rethrew to the late subscribe() call, because the
setup-depth rule marked every publication emitted during setup - is
closed by replacing the depth rule with a per-record bootstrap: a
subscription record's first delivery is its bootstrap (a throw rethrows
to the subscribe() call that owns its setup, and releases that record
alone); every later delivery is an ordinary publication whose throws
report uncaught per listener. This also subsumes the second round's
bootstrap-flag refinement. The `secondPublic` handle is guarded, and
the pooled failure oracle's `reached` now requires the observed events -
the ready listener's insert, the drain reactor's delete, and a
reconciliation batch to the throwing subscriber - not just the model's
state.

### Fourth CodeRabbit round (PR #2607, 2026-12-16)

Two findings. The architecture finding - an empty status notification
that precedes the initial snapshot completed a record's bootstrap, so a
throw on the snapshot rows no longer failed the setup - is closed: the
bootstrap mark now comes only from the first row delivery, so a
status-first startup keeps the setup armed until the rows arrive. The
reconciliation observation in the pooled failure oracle counts only the
first throwing-listener batch inside a reload window - the
reconciliation's row diff - not the queued insert and delete that
follow it.

### Fifth CodeRabbit round (PR #2607, 2026-12-17)

Two findings on the autofix head (`08559aeff`).

1. **A queued reload delivery outlived its attachment** (architecture,
   minor; confirmed by probe on the real pooled path): the round-1 drain
   keeps the queue open, so a write a listener makes during the drain
   queues a closure that captures its attachment's deliver. A probe had a
   granular subscriber, on its own queued batch, delete a row, release its
   subscription (detaching the observer), restore the row, and subscribe
   again: the reattachment seeded the restored rows, and the drain then ran
   the retired attachment's closure, whose publish selected the current
   records and delivered a phantom delete of the restored row - the
   successor's fold ended one row short of the source, while the merge
   base, which closed the queue before draining, had delivered the delete
   before the detachment. Closed: a queued run now checks that the view
   still holds the deliver that queued it, so a retired attachment's
   delivery is dropped. The failure oracle gained a `reload-drain-detach`
   dimension (a granular subscriber's detach-and-reattach dance during the
   drain of the ready listener's insert), RED on the defect at the granular
   fold comparison, GREEN after, and the unbound-delivery mutant fails it.
   A calibration drops a row from the reattached subscriber's fold and
   must fail. The same dance made during the reconciliation batch instead
   of a queued run also phantoms on the merge base (the queue was open
   there too during reconciliation); that placement is pre-existing, not
   this change's regression, and the same repair closes it - noted as a
   limit.
2. **The status-first bootstrap had no oracle** (inline, minor): no
   history covered a status-only publication that precedes a subscription's
   seed rows, so the mutant "seed on any delivery" survived every owner.
   Closed: the observer-history oracle gained
   `live-query-observer.status-first-bootstrap`, whose driver activates a
   never-started source inside `subscribeChanges`, so the setup delivers
   the loading and ready transitions before the seed rows. A throwing seed
   rethrows to `subscribe()` and the released record seeds a later
   subscription; the mutant (which makes subscribe return a live handle
   instead) fails the property at the subscribe comparison, and a
   corruption calibration must fail the same law. Wholesale mode suppresses
   setup delivery and stays outside this property.

### Sixth CodeRabbit round (PR #2607, 2026-12-17)

Three findings on the CI-green head (`4a88d3154`), all against the fifth
round's queued-delivery guard: it asked the delivery set whether the
callback was still registered, and the set identifies a direct
subscription by its callback, which two registrations share.

1. **The guard keyed on callback identity** (architecture, minor, with an
   inline twin; confirmed by probe on the real pooled path): a direct
   subscriber that unsubscribes and resubscribes the same function re-adds
   the shared set entry, so the retired registration's queued delete
   passed the guard and phantomed into the replacement (its seed had the
   restored row; the probe showed two marker deletes where one was owed);
   and of two registrations of one function, the first's unsubscribe
   removed the shared entry, so the survivor's queued deliveries - the
   ready insert, the delete, the restore - were all dropped. The merge
   base ran every surviving registration's queued delivery; the head
   could end a reload having delivered a source change to no direct
   subscriber. Closed: a queued run now checks its own registration's
   liveness flag, so a retired registration's delivery is dropped and a
   survivor's runs. The failure oracle gained a `reload-drain-shared`
   dimension (two registrations of one direct function, one retiring
   during the drain, crossed with re-registering that function with
   initial-state delivery): RED on the defect at a marker-delivery count
   comparison, GREEN after, the membership-guard mutant fails it (nine
   units), and the guardless mutant fails both it and the round-5
   granular fold. A calibration that counts the retired registration's
   phantom delete must fail.
2. **The inline finding** proposes the same repair (check the attachment's
   liveness flag instead of set membership): a duplicate of the first,
   kept as the concrete fix the first round's wording asked for.

### Seventh CodeRabbit round (PR #2607, 2026-12-17)

Two findings on the CI-green head (`fbfe0eafd`), both probe-confirmed.
Each named a promise no adopted law made, so both were presented as law
questions; the maintainer decided both the same day (decision by Kyle
Mathews, GitHub KyleAMathews, 2026-12-17, in #2607: "if you've stopped
your subscription, you shouldn't get anything more delivered", and a
baseline failure releases its record), and both were then implemented
oracle-first.

1. **A queued drain delta can deliver after its partition ends**
   (architecture, minor): a listener that writes a row and then requests
   the source's cleanup with dependents, during a reload's drain, had
   its write queued; the drain delivered the write's delta after the
   view went terminal, to still-registered consumers. A probe
   confirmed the order (the delta after the cleanup request, the view
   terminal and empty; the merge base closed the queue first, so its
   write reached consumers before the end). Law adopted: a queued
   delivery does not follow its view's end - the end arrives during the
   drain's first queued run, so every delivery the drain still holds is
   dropped, and the view's subscribers fold to the rows its reload
   showed. The failure oracle gained a `reload-drain-cleanup` dimension
   (a direct subscriber writes and requests the cleanup during the
   drain), RED at the granular fold comparison, GREEN after a queued run
   also checks the view's end, and the guardless mutant fails seven
   units. The driver does not reload the reference Collection after
   this step: the source is ended, and a reload would restart it.
2. **A deferred seed failure reported uncaught and the record stayed**
   (architecture, minor): a granular subscription whose seed queues
   behind an ongoing dispatch returned its handle before the seed ran,
   so a listener throw on that seed was an ordinary uncaught report
   while the registration kept receiving deltas on a baseline its
   listener never held. A probe confirmed the behavior, including the
   later deltas. Law adopted: a baseline failure releases its record,
   whether the seed runs inside subscribe (which rethrows) or deferred
   behind a dispatch (which reports the throw uncaught and retires the
   record - a subscription whose baseline never landed receives no
   later deltas). The history oracle's grammar gained a throwingSeed
   axis on the addPeer reaction (the added peer throws on its deferred
   seed), RED against the pre-fix observer at the eligibility ledger -
   the retired record received a later publication - GREEN after the
   setup marks a still-queued bootstrap `deferredSeed` and the flush
   retires such a record on its throw, and the no-retirement mutant
   fails six units. The wholesale history only counts the state: its
   setup suppresses listener delivery until it returns.

### Gap-check round (PR #2607, 2026-12-18)

The completed gap run (below) surfaced four surviving mutants anchored
on lines this change added. Three closed and one was allowed by the
maintainer, all decided the same day.

1. **A held view's reload reconciliation diffed rows by object
   identity** (correctness, found by the gap check): a reload
   re-materializes the group's rows, so a view that held a row through
   a failure and reloaded an unchanged source delivered a spurious
   `update` for that row - probe: one row, equal value, reload, one
   batch `[update:row1]` with a fresh row object - where the model's
   stated rule ("the reconciliation delivers the difference between the
   held rows and the group's rows now") and a Collection's own row
   values are value-based. Because identity always differs after a
   re-materialization, `changes` was never empty, which is why the
   `changes.length > 0` guard's mutants survived. Law adopted
   (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-18, #2607):
   the reconciliation delivers the value difference - a row whose
   value did not change delivers no change, and a reload that
   reconciles no changes delivers no batch, by the same rule as a
   Collection's own row values (`sameRowValue`). The failure oracle
   gained the state `a held view reloads unchanged rows` with a
   constructed history, an exact per-window `reload reconciliation
   batches` checkpoint (plain reloads only: a write variant's ready
   listener queues its row behind the reconciliation, which a
   first-batch observation could not tell apart), and the model
   prediction from the value difference. RED on unchanged production at
   the new checkpoint, shrunk to `[insert, fail, reload]`; GREEN after
   the diff compares row values (`sameRowValue`); the always-true guard
   mutant - the gap run's M548/M550 pair, behaviorally one mutant -
   fails six units, and the identity diff is the RED itself.
2. **A drain that empties blocks the event loop under the mutant**
   (`waiting.length > 0` → `>=`): the gap run judged it indeterminate
   because a hand-applied run blocks the event loop inside the drain
   and never completes - vitest's own timeout cannot fire - so the
   suite hangs until its runner kills it. Verified by hand: killed by
   hang on every reload, the judgment's classification limit, not a
   survivor.
3. **The second pre-baseline throw in one flush** (`seedFailure`
   holder, `live-query-observer.ts` M428): no generated history takes
   the branch - each setup publication gets its own flush and the
   unseeded record is the sole target of its seed flush; a probe
   confirmed the reachable routing (pre-seed status throws report
   uncaught through the Collection's emitter, the replay-path throw
   rethrows to `subscribe()`), and reaching the branch needs a
   reentrant write by another actor during a first setup's dispatch,
   which no current grammar generates. Allowed as an anchored gap
   (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-18, #2607);
   the coverage map records it with the round-2 law it enforces.

### Formal-model round (PR #2607, 2026-12-22)

A TLA+ model of the observer's dispatch (`ObserverDispatch.tla`: records,
the publication queue, the inline and deferred bootstrap rules, retirement,
and the in-flight target rule) was checked by TLC, exhaustively over two
records and up to four publications. Its invariant for the 2026-12-17 law
("a subscription whose baseline never landed receives no later deltas")
failed: a publication emitted before a deferred record's baseline throw,
and delivered after it, still reaches the retired record, because a
publication's targets are captured when it is queued.

1. **A record cut off by its baseline failure received an update already
   in line** (correctness, found by the model): a scratch probe through
   `createLiveQueryObserver` confirmed it. Two listeners show a row; during
   a status notice one mounts a peer whose listener throws on its first
   rows (its deferred seed), and the other writes. The peer's seed throws,
   reports uncaught and retires the record - and the write's update, queued
   behind the seed, still calls the peer's listener. A write made during a
   rows delivery does not show it: the Collection holds that write until
   the observer's queue drains. Law adopted (decision by Kyle Mathews,
   GitHub KyleAMathews, 2026-12-22, #2607): a subscription whose deferred
   baseline throws is cut off at that throw and receives no further
   delivery, including an update queued before the throw. A mid-delivery
   `unsubscribe()` keeps the in-flight rule. The history grammar gained
   `mountOnSeed` (a late subscriber mounts one or two peers and writes
   during its own seed, a flush outside any Collection publication), the
   `addPeerWrites` flag (the rows-delivery path, where the Collection holds
   the write), and the states `command:mountOnSeed`,
   `reaction:addPeerWrite`, and `reaction:retiredInFlight` (granular). RED
   on unchanged production, through the gap check: 11 of 184 tests failed
   at `assertHistory:988` (law: listener eligibility ledger), shrunk to
   `subscribe 0 · publish v0 · mountOnSeed(listener 1 mounts peer 2, which
   throws; writes)`, the cut-off peer receiving the update. GREEN after a
   retired record leaves every queued publication's recipient list. The
   fix itself is the RED's mutant; the guard mutant `at !== -1` → `true`
   (M428), which splices the last recipient of a queued seed that does not
   name the retired record, is killed by the two-peer history.
2. **The bootstrap label in the history driver**: the driver labelled every
   delivery made during a listener's own `subscribe()` call as its
   bootstrap. Before `mountOnSeed` only the seed arrived there; now a write
   made during the seed arrives in the same call. The label is now the
   listener's first delivery (inline or queued), which keeps every earlier
   history's labels.
3. **A seeded peer's later throw** (gap M413/M415, the `seeded` marking): no
   history had a peer whose deferred seed landed throw later on an
   ordinary publication. The constructed history `a peer seeded behind a
   dispatch throws later as an ordinary listener` distinguishes an
   ordinary throw (uncaught, the peer keeps receiving) from a baseline
   failure (cut off).

4. **A listener whose setup throws received its own queued write**
   (correctness, found while closing item 1): a probe through
   `createLiveQueryObserver` showed a late subscriber at rest that writes
   and then throws on its own first data (inside `subscribe()`) is called
   again with its write's update before `subscribe()` throws, because the
   setup failure is held until the queue drains and the record is released
   only then. Law adopted (second decision by Kyle Mathews, GitHub
   KyleAMathews, 2026-12-22, #2607: "core can only stop delivery once the
   error is received"): once a subscription's listener throws during setup
   or on its first data, the observer calls that listener no more,
   including for updates already queued; `subscribe()` still throws a setup
   throw to its caller, and a throw after `subscribe()` returned is
   reported uncaught. The grammar's `mountOnSeed` gained `selfThrows` and
   the state `reaction:setupCutOff` (granular), with a check that
   `subscribe()` throws exactly the listener's failure. RED on the code
   with item 1's fix: 19 of 192 tests failed at `assertHistory:988`, every
   difference the throwing listener's extra delivery. GREEN after every
   setup or baseline failure leaves the subscriptions and the queued
   recipient lists at the throw; the second pre-baseline failure in one
   flush (the 12-18 allowed branch) now shares the deferred failure's
   branch and also retires its record, so that branch and its allowance
   are gone. The first full gap run after the fix left two survivors on
   the fix's own lines: removing `retire()` and removing the setup branch's
   `subscriptions.delete`, the first because the delete duplicated the
   removal and the second because no history emitted a publication after a
   setup throw within the same flush. The delete moved into the setup
   branch alone, and `mountOnSeed` gained `secondPeerVersion` (the second
   peer writes on its own seed, after the throw) with the state
   `reaction:writeAfterSetupCutOff`; both mutants are killed. The TLA+
   model gained `InvNoCallAfterSetupThrow`: it holds exhaustively with the
   fix (158,409 distinct states) and fails with the cut-off reverted.

Comparison with the same seed (2607) and source
(`src/live-query-observer.ts`) before (`ba5e139af`: 463 mutants, 294
killed, 12 crashed, 169 gaps) and after (run `ea9d83cd7f9b`: 467
mutants, 303 killed, 12 crashed, 164 gaps): every mutant shape killed
before is killed after, except the two separate guards the cut-off
merged (`subRecord.deferredSeed` and the second-failure `seedFailure`),
whose merged condition's three mutants are all killed. The only
`flushPublications` survivors, before and after alike, are line 706 (the
`this.dispatching` reentry guard) and line 734 (`deliver` → `true`).

### Ledger totals (33 findings)

fixed-now 27; confirmed-open 3 (the cross-adapter witnesses, recorded
as open limits in the coverage map with owners); design-decision 1
(Opus's proposal: an internal live-query subscriber's throw now leaves
that query silently missing its batch — presented to the maintainer,
out of this change's scope); refuted 1 (the `requestSnapshot` half of
the release finding, kept as the demand path's owned failure signal);
duplicate 1 (the sixth round's inline finding, the same repair as its
architecture finding, with the concrete liveness-flag fix kept).
Stale 0. The seventh round's two findings entered as design decisions
and closed as fixed the same day: the maintainer adopted both laws. The
gap-check round's identity-diff reconciliation entered and closed as
fixed the same day, with one anchored gap allowed and one mutant killed
by hang with recorded evidence. The formal-model round's in-flight
delivery to a cut-off record entered as a design decision and closed as
fixed the same day, once the maintainer adopted the law; the round also
closed the two gaps on the `seeded` marking and killed the fix's own
guard mutant; its setup-throw counterpart, found while closing it,
entered as a design decision and closed as fixed the same day.

A follow-up sweep over the reviewed head found two regressions in the
first review fixes, both closed in the same commit: the observer's
bootstrap throw must still rethrow to the subscribing caller (the
setup-ownership law; `flushPublications` now distinguishes setup
publications through a setup depth, so an ordinary publication reports
uncaught per listener while a setup one rethrows), and a snapshot
request's publication must keep its synchronous rethrow (the ordered
loader's request-failure contract, above). The Arca sweep's failing
suites (`live-query-observer-history`, `ordered-source-loader`,
`pooled-live-query-gc-oracle`) all pass after the repair.

### ORC accounting (for this change's claims)

- ORC-001/002/003: each new or changed property states its law,
  authority (the 2026-12-16 decision), and limits beside the model;
  models are eligibility ledgers independent of production dispatch.
- ORC-004: the throwing-subscriber grammar's axes are the command
  grammar, the exact failure value, and the filter; the layout grammar
  crosses unsubscribe target, additions, and both throw flags; the
  failure grammar adds the drain write. Reach is enforced, not sampled.
- ORC-005: the drivers exercise the public APIs (`subscribeChanges`,
  sync `commit()`, `reload()`, `releaseSnapshot`, `requestSnapshot`)
  and compare at the published checkpoints.
- ORC-006: the mutant list above; a `calibrations` entry corrupts the
  failure oracle's report counts and must fail.
- ORC-007: every generated property runs a fixed-seed and a random
  campaign with the same grammar and budget.
- ORC-008/009: the models retain only the state the observations use;
  vocabulary follows the glossary (publication, sync run, reload,
  truncate replay).
- ORC-010: captures restore in `finally`; failed histories keep the
  primary failure.
- ORC-015: declared states have constructed histories; the censuses
  print.
- ORC-012: this record.

### Gap check

`oracle-gaps --env-prefix TANSTACK_DB_ORACLE --package packages/db
--source src/collection/changes.ts,src/collection/subscription.ts,src/live-query-observer.ts,src/scheduler.ts,src/query/pooled-live-query.ts,src/utils/callbacks.ts`
runs against the pushed head on the Arca host `arca.ssh`, report
`db2602-gap11` (run id `072705b3736d`, 2,539 mutants judged, 454
survived), against `22b2326cc`: the follow-up type fix `8a7b83202`
touches only the oracle file's type annotation, so the production-mutant
results carry (the run's one typecheck error in that file is exactly the
error that commit fixed; the other two typecheck notes are pre-existing
in other owners). The surviving mutants were cross-checked against this
change's added lines: almost all are the repository's standing gaps, and
four sat on lines this change added. The gap-check round above closes
them: two by the reconciliation law's new checkpoint, one by recorded
hang evidence, and one by maintainer allowance (recorded in the coverage
map). Earlier runs were discarded: the partial runs on intermediate
heads (`db2602-gap` through `-gap6`) moved under the tree (the first
four also omitted `subscription.ts` and `live-query-observer.ts` from
`--source`), `db2602-gap7` exhausted its 8 GiB Node heap mid-baseline
(the runner now gets 24 GiB), and `db2602-gap8`, `-gap9` and `-gap10`
were stopped when the fifth, sixth and seventh rounds moved the head
again.

## Removed tests

The unit tests that asserted the retired rethrow contract were removed
(`packages/db/tests/query/scheduler.test.ts`,
`collection-lifecycle.test.ts`, `collection-sync-reentrancy.test.ts`,
`live-query-observer.test.ts`, `optimistic-transaction.test.ts`,
`transactions.test.ts` (only the parked-echo cell),
`collection.test.ts`, `local-only-direct-write.test.ts`,
`local-storage-peer-history.test.ts`,
`query/bucket-facade-rollback.test.ts`, and the query-db
`ownership-lifecycle.test.ts` test): the writer's commit rejecting with
a listener error, the deferred rethrow of the first listener failure
past the graph, the truncate receipt rethrow, the observer
peer-publication rethrow, the restoration AggregateError, the
parked-echo commit rejection, the rollback recompute rethrow, the
direct-write rethrow, the post-Storage-acceptance throw, the facade
rethrow, and the query-db ownership listener. Their surviving delivery
semantics are carried by the oracles above; the three cross-adapter
witnesses are recorded as open limits.
