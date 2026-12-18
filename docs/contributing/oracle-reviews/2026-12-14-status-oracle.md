# Status oracle: the third conformance-oracle slice

This record covers the status slice of the move of the shared conformance
suite to `oracleProperty` (#2541, #2553), on the branch
`test/conformance-status-oracle`, based on `0b539501b`. Every run below used
`@tanstack/oracles` 0.0.6, built from its release commit `745ae8901` and
installed locally with a `file:` pin that is not committed.

## What changed

- `packages/db/tests/conformance/status-oracle.ts` replaces nineteen suite
  scenarios with four laws, registered with each framework's driver and hook
  in the six `conformance-oracle` files as `framework.<driver>.status.<law>`.
- `packages/db/tests/conformance/controlled-source.ts` is the driver hook for
  failures: a source that starts ready, loading, failed or crashed, eager or on
  demand, and is failed with its sync run's `fail()` and crashed with a
  `reload()` whose run throws, so no scenario reaches the private
  `_lifecycle` any more. It replaces the deferred, sync and error sources.
- Every driver gives `statusSurface()` and `rows()`, which read the hook's
  fields raw, and every driver declares `disabledRepresentation: 'absent'`.
- Vue, Solid, Svelte and Angular project core's live-query observer snapshot,
  as React and Preact do. They gain `isEnabled`; a disabled query's `data`,
  `state` and `collection` are `undefined`; Angular's reads before an effect
  show the current input; Solid's cleanup of a loading supplied Collection
  shows `cleaned-up`.
- error-handling.md and ARCHITECTURE.md law 16 say that the rows a query held
  stay at `error` and `crashed`, and that a live query created after its
  source failed shows that status with no rows.
- Eighteen existing tests that asserted the old disabled `[]` runtime and
  types were removed (the unit-test ratchet allows removal, not change).
- The pooling oracle's sharing law counts the checkpoint after a parameter
  change once the replaced Collection has retired (see "Pooling sharing
  checkpoint").
- After the review of `56ddfc5a0` (see "Review"), every read shows the
  current state: Angular subscribes its observer when it builds it, Vue and
  Svelte read the current observer until their effect attaches it, and Solid
  throws to its boundary only before readiness. In core, a pooled view
  created while its source is at `error` or `crashed` reads an empty group.
  Vue's `useLiveInfiniteQuery` gains `isEnabled`, and Vue starts an idle
  supplied Collection again.

## Laws and authority

- Lifecycle: at every read, `status` is `disabled` for a disabled input, the
  source phase for a supplied source Collection, and for a live query
  `crashed` once its source crashed, else `ready` once its eager source was
  ready or its on-demand request settled, else `error` when its source failed
  its first load, else `loading`; a cleaned-up supplied Collection reads
  `cleaned-up`; a supplied live query that was not started may read `idle`
  before the binding settles.
- Flags: at every read, each flag is its row of the Status table for the
  `status` read with it, `isReady` is also true while disabled, `isSyncError`
  is `ready` with a tree that has errors, and `isEnabled` is every status but
  `disabled`.
- Rows: at every read, `data` and `state` hold the selected rows the source
  delivered, while loading, once ready, and after a failure or a crash for
  the bindings that held them; a live query created after its source failed
  and a cleaned-up supplied Collection hold none; a disabled binding's
  `data`, `state` and `collection` are `undefined`.
- Health: at every settled read, the source's node shows what its sync
  adapter reported, with the exact values; the root `error` stays null once
  the query is ready; the tree keeps its identity until its content changes;
  a report before the first ready or after `fail()` throws.

Authorities: docs/guides/error-handling.md (the Status table, "Two rules
make status predictable", the health tree, the sync adapter calls),
ARCHITECTURE.md laws 10, 16 and 17, error-surface RULES R6, the live-queries
guide's disabled list and `startSync` row, and these decisions by Kyle
Mathews (GitHub KyleAMathews):

1. (2026-12-10) `isEnabled` is a field of every adapter.
2. (2026-12-10) Failures are triggered through a public driver hook.
3. (2026-12-14) Vue, Solid, Svelte and Angular project core's observer
   snapshot.
4. (2026-12-14) Every read shows the true status, not only the settled one.
5. (2026-12-14) At `error` and `crashed`, the rows a binding held stay.
6. (2026-12-14) A disabled query's `data`, `state` and `collection` are
   `undefined` in every adapter.
7. (2026-12-14) A live query created after its source failed shows its
   status with no rows; nothing reloads the source.
8. (2026-12-14) Each law is its own `oracleProperty`; running the histories
   once per oracle is a framework change (TanStack/oracles#458).
9. (2026-12-15) The gaps that remain in the rewritten hook functions get an
   allowance here and are tracked in #2590.
10. (2026-12-15) The pooling oracle's sharing law counts the checkpoint after
    a parameter change once the replaced Collection has retired, within the
    500 ms bound of its unmount checkpoint.
11. (2026-12-15) A driver whose `errorSurface` is `throw` (Solid) throws from
    `data` to its error boundary only while the binding never showed data:
    at `error` or `crashed` before that binding's live query, or its
    supplied Collection, was ever ready. After it was ready, a failure keeps
    the rows readable, and `data` does not throw.
12. (2026-12-15) Rows that a sync adapter writes after its own `fail()` after
    readiness still apply. The removed `sync-errors-after-readiness` scenario
    is the prior authority. error-handling.md says that the adapter sends no
    more updates, but that a write it still makes applies.
13. (2026-12-15) `reload()` recovery is in the status oracle's grammar. A
    pooled live query created over a failed source holds no rows only until
    its source loads again; results are the same with or without pooling,
    and a live query created after its source failed still holds none while
    the source stays failed.
14. (2026-12-15) After a toggle, the rows law requires at least one real
    framework publication, and the last published turn equals the settled
    read. Drivers record only the framework's own publications, as
    `publication-laws-oracle.ts` requires.
15. (2026-12-15) In Vue, reads after a rejected input show the last good
    snapshot, kept in a variable rather than computed's previous-value
    argument. Each adapter keeps its own rule for its rows and Collection;
    the oracle judges the status and flags of the adapters whose rule is the
    last snapshot.
16. (2026-12-15) A read after unmount returns the last snapshot and never
    builds or subscribes an observer.
17. (2026-12-15) Decision 12 extends to writes before readiness: a sync
    run's writes after its own `fail()` apply before readiness too.
18. (2026-12-15) Pooled and unpooled behave the same, by the guide's rule: a
    live query at `error` keeps the rows it held and takes no later writes
    (error-handling.md: it "no longer updates"). Decision 17's writes apply
    to the source, not to a live query at `error`.
19. (2026-12-16) Every adapter that throws or reports a rejected input
    reports it with the value its query callback threw, `undefined`
    included.
    Solid amendment (2026-12-16): only on Solid, the first report may
    instead be Solid's wrapper, an Error whose `cause` is exactly the thrown
    value. Solid's runtime (solid-js 1.9 `castError`: `new Error(typeof err
    === "string" ? err : "Unknown error", { cause: err })`) wraps a thrown
    value that is not an Error before any computation or error boundary sees
    it. The Solid driver declares this as `rejectionReport`; an Error with
    another cause, an Error with no cause, any other value, or no report
    stays wrong.
20. (2026-12-16) After unmount every field shows the last result the binding
    showed; `collection` is frozen with the snapshot it belongs to.
21. (2026-12-16) A subscriber whose change callback throws does not stop
    delivery to the others, and the throw is reported as uncaught, in the
    pooled partition's change delivery and in a reload's catch-up.
    Revised (2026-12-16): deferred to
    https://github.com/TanStack/db/issues/2602 ("A throwing change
    subscriber: deliver to the others, and report the error as uncaught"),
    with no production change and no throwing-subscriber dimension in this
    pull request. The pooled partition still stops at the first throwing
    subscriber: a known open defect tracked there.

The design grammar card ran before the oracle was written (trigger: the work
replaces an existing model). Its reduced model replaces the scenarios'
serial counter with a "changed since the last checkpoint" bit, derives the
flags and the stopped run, and folds the scenario families into one status
function over a readiness latch.

## Reach

Twenty-six constructed histories, each built in front of the generated
steps (a trailing cleanup stays last), enter all forty-two declared states in
every campaign (forty-one for React and Preact, which have no read before a
flush), among them an on-demand query ready before its source, rows
held at a failure, a failure after readiness, every report outcome, a live
query created after its source failed (pooled and unpooled), reads before the
first flush after a source change, a reactive `findOne`, a disabled input
that returns `undefined`, the four ways a supplied live-query Collection is
built (with and without `startSync`), and a cleaned-up supplied Collection.

After the review the grammar has `beforeFlush` steps, pooled inputs, a
reactive `findOne`, and `disabledAs`; drivers declare `synchronousReads`. The
oracle reads at mount, right after an input change (`observeNow`), right
after each synchronous source step for drivers with `synchronousReads` (a
mirror of the binding's Collection), at every settled checkpoint, and at
each published turn of a reactive input after a toggle.

## RED, GREEN and mutants

- RED, on unchanged production, local runs of each adapter's conformance
  oracle file filtered to the status laws (logs kept outside the repository):
  React and Preact pass 235 of 235; Vue fails 46 and Svelte 46 (no
  `isEnabled`; disabled `[]` and an empty Map); Solid fails 50 (those, and a
  cleanup of a loading supplied Collection that reads `error` and throws
  "Collection preload was abandoned during cleanup"); Angular fails 90
  (those, and `idle` with no rows before its first effect over a ready
  query). After decision 6, the rows law also judged `collection`: Vue,
  Solid, Svelte and Angular each failed 14 (`null`), React and Preact passed.
- GREEN: all six pass 261 of 261 status tests.
- RED after the review's oracle changes, on the production of `56ddfc5a0`
  (status and pooling laws): React 4 and Preact 4 failures (a pooled live
  query created after its source failed shows held rows); Vue 30 (a read
  right after an input change shows `disabled` beside a new Collection);
  Svelte 35 (the same, and reads before the first flush that keep `loading`
  while the Collection is `ready`); Solid 15 (`data` throws after a crash
  that follows readiness); Angular 12 (reads before the first effect keep
  the first snapshot). GREEN after the fixes, on `@tanstack/oracles` 0.0.7:
  React and Preact 494, Vue, Svelte and Angular 496, Solid 497.
- Mutants after the review: core's empty group key removed (rows, 4 React
  tests); Vue's snapshot from the attached observer (lifecycle, 30) and its
  rows from the attached views (rows, 16); Svelte's published check
  loosened (lifecycle and rows, 31); Solid's original throw after readiness
  (rows, 13) and a shared ready flag instead of one per Collection (rows,
  6); Angular's cached detached read (lifecycle and rows, 8).
- Mutants, each killed by the law named:
  - Vue: disabled `data` returning the reactive array (rows, 8); `isEnabled`
    always `true` (flags, 7).
  - Svelte: `state` given while disabled (rows, 8); `isEnabled` always `true`
    (flags, 8).
  - Solid: the rethrow in the preload catch restored, the cleanup defect
    (rows).
  - Angular: the snapshot read `untracked` (lifecycle and rows at the
    `setParam` read, 6); the original mount read of `idle` with no rows
    (lifecycle, flags and rows, 53).
  - Core: the disabled snapshot's `isReady` set to `false`, M109's behavior
    (flags, 11 React tests).

## Regression

On Arclet `arcapool-6`, each touched package's whole suite: Vue and Svelte
pass; Solid and Angular pass every test (1091 and 809) and fail only an
empty `describe` that the test removal left, now removed; core passes
79603 and failed one test that lists the adapters' `@tanstack/db` imports,
because Solid imported `isFailedStatus`, which it no longer does; React
passes 8235 and reports eight typecheck errors from a host that had not
built `react-db`; Preact fails one random-seed campaign of the pooling
oracle (see "Pooling sharing checkpoint"). That run used `56ddfc5a0`; the
regression after the review fixes and the merge of main runs with the gap
reports below.

## Gap reports

The table below is from `56ddfc5a0` on `@tanstack/oracles` 0.0.6. The
reports after the review fixes, on 0.0.7, rerun before (main at `c1458a133`)
and after (`a770f29b4`) for the four hooks and core's
`src/query/pooled-live-query.ts`.

Seed 2541, `--contexts 2`, on pool Arclets, each hook's owned file before
(main at `0b539501b`) and after this branch, compared by stable key. No
kill on a shared key was lost in any package. React's and Preact's hooks did
not change, and the removed scenarios were ordinary suite tests that the gap
check does not credit, so their reports were not rerun.

| Package | Before: killed / survived / unreached / other | After: killed / survived / unreached / other |
| --- | --- | --- |
| Vue | 68 / 33 / 2 / 2 crashed | 77 / 14 / 1 / 0 |
| Solid | 98 / 77 / 17 / 2 | 97 / 67 / 2 / 1 crashed |
| Svelte | 105 / 46 / 9 / 1 crashed | 95 / 45 / 9 / 1 crashed |
| Angular | 25 / 3 / 0 / 92 setup-error | 21 / 0 / 0 / 72 setup-error |

Angular's three survivors (M57, M76, M109) are gone with the lines they
mutated. Its setup errors are TanStack/oracles#430, which deletes the
globals Angular installs at load after the first mutant in a context.

The gap check also drove production cleanup: Vue's `data` branch for a
disabled input, its unread initial snapshot, and its explicit start of an
idle supplied Collection (a subscriber starts it) are removed, and so is
Svelte's copy of the snapshot's rows. The rows law first allowed a Solid
read at `error` to return; the survivors showed that weakened the removed
`error-status` scenario, so it now requires the throw, with a calibration
for each error surface.

Remaining gaps, all in the hook functions this branch changed:

- Vue (15): input unwrapping and Collection detection, the on-demand warning,
  the dependency list, compile-error propagation, and rebuilding the keyed
  map instead of applying changes; all were gaps before this branch.
- Solid (70): the Suspense resource and its local preload wait, a pair of
  cleanup paths that each cover for the other, dropped `publish()` calls
  that only a reactive consumer would notice, the exact error a boundary
  receives, and the same input and rebuild classes as Vue.
- Svelte (55): every one was a gap before this branch; no new key survives.
- Angular: the 72 setup errors.

## Pooling sharing checkpoint

The pooling oracle's sharing law failed on `main` too for seed -321949572,
path `7:0:1:1:2:2:3:4:4:4:4` (Preact): one unpooled reactive binding with
`pool: undefined` switched groups, and at the settled checkpoint after the
switch the source had two subscribers, because the replaced live-query
Collection still waited out its 1 ms `gcTime`. When that Collection retires
belongs to the binding retention law. By decision 10 the driver now waits,
within 500 ms, for the replaced Collection to reach `cleaned-up` before it
records the checkpoint. The counterexample passes, and every adapter passes
its 149 pooling tests. After the review, the driver waits only when the
switched binding does not share, because reading `status` on a pooled public
view builds a live-query Collection under it; the counterexample is a fixed
history.

## Review

Three model families reviewed `56ddfc5a0`: Anthropic (Claude Fable 5.2),
OpenAI (GPT-6.1-Sol) and Google (Gemini 4 Carbon), each with the
oracle-review skill and the same brief. All three found that the commit
hook's `eslint --fix` had changed six Angular test bodies (fixed by keeping
`collection` nullable and restoring the file). The reviews then found the
classes listed under RED after the review: Angular's cached read before its
first effect (OpenAI), Vue's and Svelte's torn reads after an input change
(all three), Solid's rows unread at a failure (all three), Solid's throw
after readiness (Anthropic, decision 11), a pooled live query created after
its source failed (Google), Vue's `useLiveInfiniteQuery` without
`isEnabled` (Google and Anthropic), and Vue's explicit start of an idle
supplied Collection being observable after all (Anthropic, which refuted
this record's earlier claim that no history could observe it). Smaller
findings changed the grammar (pooled inputs, a reactive `findOne`,
`disabledAs`, a trailing cleanup that keeps the generated tail, `startSync`
on every built path), the calibrations (the root error once ready, a
cleaned-up Collection's rows, a report before readiness, the mirror and
published turns, each error surface), the pooling driver's wait, and the
limits.

## CodeRabbit review

CodeRabbit reviewed `56ddfc5a0` and `a770f29b4`. Of its 26 findings, these
changed the oracles, with production unchanged except for Solid:

- Solid showed `ready` with empty `data` and `state` before its first effect
  over a ready Collection, because it seeded its rows only in that effect.
  The Solid driver now takes the mount read inside the root's setup
  (`mountWithSetupRead`), where a component body reads the hook. RED on the
  working tree's production: Solid fails 50 status tests, all `rows` at
  `mount read` (shrunk: a ready eager source with one row, a callback input).
  Solid now seeds its views at setup; GREEN 368 status tests. Mutant: the
  setup seeds `data` but not `state` (rows, 50). This is the class that the
  Google review reported as a torn first render (G3), which the earlier round
  did not reproduce because the Solid mount read followed the effects.
- `state` counts only as a keyed map (an empty array no longer passes), and a
  health field that the tree leaves out differs from an explicit `null`; each
  has a calibration that edits the real driver's reads, and each calibration
  fails under the old projection.
- Two constructed histories write after an on-demand query's source becomes
  ready (a list and a `findOne`), the removed lagging-source scenarios'
  update after `markReady`, with the new declared state `write after an
  on-demand query's source is ready`.
- Reach: `crash after readiness` needs an enabled input; `reads before the
  first flush after a source change` needs a source change and a binding
  with a read before the flush, and only drivers with `synchronousReads`
  declare it.
- The pooling oracle reads rows and the publication log at the settled cut
  and waits for the replaced Collection only before it counts subscribers.

GREEN after these changes, status and pooling laws, one adapter at a time:
React 520, Preact 520, Vue 522, Angular 522, Svelte 522, Solid 523.

Open from that review: a pooled view created over a failed source keeps its
empty group after a successful `reload()` (probe: pooled `ready` with no
rows, unpooled shows the row); Vue's read after an input change caches the
new Collection's snapshot, so a source step before the flush is not seen;
Vue's flag reads throw a `TypeError` after a rejected query callback when no
snapshot was read before; Angular's retained signals build and subscribe a
new observer when read after the injector is destroyed and the input
changed; Solid's `data` throws when its Collection becomes ready and crashes
inside one Solid `batch`; and whether the final published turn after a
toggle must equal the settled read.

## Decisions 13 to 18

Each change below ran RED on the production before it, one adapter at a
time, with `-t "status|pooling|binding-retention"`, then GREEN after it.

- Reload (decision 13). The status grammar gains `reload`: a reload of the
  binding's own Collection after its eager source's run stopped. The
  controlled source's runs after its first write the rows it holds as one
  snapshot and mark it ready. RED: every adapter failed `rows` at the
  settled read after the reload of a pooled live query created after a
  failed first load (ready, no rows). A new core oracle,
  `packages/db/tests/query/pooled-live-query-failure-oracle.property.test.ts`,
  judges the view against the live-query Collection created and reloaded
  with it; RED 9 of 17 on unchanged core. Fix: a pooled view created over a
  failed source is held (status `error`, no rows) until its own Collection's
  `reload()` loads the source again, which delivers its rows and status.
  GREEN: core 17 of 17; the existing pooled live query oracle 20 of 20 and
  the pooled GC oracle 58 of 58. Mutants: a view never held, and a reload
  that keeps the hold (9 failures each). Core's surviving `>` to `>=` mutant
  on `shape.residual.length > 0` also survived before this branch (as M547
  on `c1458a133`); it changes only work (an always-true filter copies the
  group's rows), which no oracle observes.
  The random campaign then found the reload delivering its rows before its
  status, which left the observer's health tree at the old `error`; the
  pooled late-reload history now writes after the reload (Solid failed it
  twice on that order), and the reload announces its status first. The
  health law does not compare the root node's status, which is how the
  stale tree passed the read right after the reload.
- Published turns (decision 14). After a toggle the rows law requires at
  least one publication and a last published turn equal to the settled
  state; the Angular, Solid, Vue and Svelte drivers no longer append a turn
  read from the getters after an input change. No adapter failed it; two
  calibrations reject an empty log and a stale last turn. Dropping the
  appended turn for an unchanged input too failed the suite's existing
  `source-id-reuse` scenario on Vue and Angular (a step that repeats the
  input owes a publication, and a signal binding publishes nothing for it),
  and the unit-test ratchet forbids changing that scenario, so the drivers
  still repeat the last value for an unchanged input only. Every toggle the
  status oracle judges changes its input. By the maintainer's ruling
  (2026-12-15), decision 14 is a law for steps that change the input, and
  the repeated record for an unchanged input is an implementation detail of
  the drivers.
- Rejected input (decision 15). The grammar gains `reject`, last in its
  history, optionally before any read. React, Preact, Angular and Svelte
  throw the rejection from their reads; Vue and Solid declare that their
  status and flags keep the last snapshot, and only they are judged. RED on
  Solid: a status read after a rejection before any read threw. Vue's
  `TypeError` needs a first read after the rejection, which the Vue driver's
  publication watcher never leaves (it reads at mount); a direct probe
  reproduced it on Vue 3.5. Fix: Vue keeps the last snapshot in a variable,
  and Solid falls back to its last snapshot when its observer memo throws.
- Reads after unmount (decision 16). The binding retention oracle changes
  each controllable binding's input once after unmount, for drivers whose
  fields read synchronously, and requires the same result and the same
  exposed Collection. RED: Vue 15 and Angular 15 failures (the result showed
  the new input's rows). Fix: Angular's resolved input and Vue's binding
  stay as they were at destroy or unmount, so nothing is rebuilt. Mutants:
  Angular's guard removed (15), Vue's guard removed (15, through the exposed
  Collection).
- Writes after a failed first load (decisions 17 and 18). The grammar
  generates a write after `fail()` before readiness for every input: the
  source takes it, and a live query at `error`, pooled or not, keeps the
  rows it held. RED, React's status laws: the pooled histories failed
  `rows` at the read after the write (3; the unpooled ones passed); the core
  failure oracle, extended with views created while the source loads and a
  later `fail` step, failed 5 of 21, every difference on the pooled view
  (the live-query Collection matched the model). Fix: a pooled view holds
  the rows it showed when its source failed, takes no later change, and on
  its own reload delivers the changes from the held rows to its group's.
  GREEN: core 21 of 21. Mutant: a failure that holds nothing (5 of 21
  fail).
- Solid ready and crashed in one `batch` (R2-05): the contract's `batch`
  seam and a `ready-crash` step. RED on Solid: `data` threw. Fix: Solid
  records readiness when the observer publishes it. Mutant: readiness only
  in the memo (rows, 2).
- A source step during an input change (R2-07): `toggle-then` runs the next
  synchronous step after the input changes and before its flush. RED on Vue:
  the read before the flush kept `loading` and the old rows. Fix: Vue's
  fields and rows are read through a ref that evaluates on every read.
  Mutant: the cached reads (lifecycle 2, rows 2).

GREEN, status, pooling and binding retention laws, after decision 18: React
811, Preact 811, Vue 817, Angular 814, Svelte 814, Solid 819; the suites of the four adapters
whose drivers changed (Vue 90, Angular 45, Solid 54, Svelte 87) pass too.

## CodeRabbit's fourth review

CodeRabbit reviewed `a1518a346` (19 findings). The core failure oracle now
reads each view's root `error`, folds a granular subscriber's changes, reads
a view right after its own reload, puts an app status listener that throws
first on every view and Collection, and generates deletes, a cleanup with
dependents, and a write or delete from a `ready` listener during a reload.
RED on the pooled view of `a1518a346`: 21 of 33 (a reload's throwing status
listener rejected the reload, masking the rest). Each fix has its own mutant
in that oracle:

- a cleanup that ends the partition discards the held rows (mutant: the hold
  kept, 5 failures);
- each status listener of the reload gets its own call and a throw is
  reported uncaught, as from a Collection's emitter (mutant: 16 failures);
- the reload reconciles one snapshot taken before it notifies, and changes
  made meanwhile wait behind it (mutant without the wait: 3 granular
  failures);
- a held view keeps its own failure as its root `error` after another view's
  reload recovers the source (mutant: 11 failures);
- a delete during a hold reaches the view on its reload (mutant: a
  reconciliation without deletes, 2 failures).

GREEN: core 33 of 33. Solid: a read inside a `batch` right after an input
change showed the previous Collection's rows beside the new status (the
Solid driver now runs the change and that read in one `batch`; RED 12 rows
failures); Solid reads rows from the snapshot until its effect moves the
views (mutant: `state` from the stores, 12). Angular: a first read after
destroy subscribed when nothing had read the binding before (the retention
oracle gained histories that read nothing before unmount; RED 8, the
supplied Collection had a subscriber again); the observer of a destroyed
binding stays detached.

## Decisions 19 to 21 and the CI repair

CI on `2f5a5a56d` failed four neighbouring laws, each from this branch:

- `source-health-oracle`'s pooled-nested histories (and random seed
  -1937823493, path 0:5:3:3:4:4:4): its model says a pooled view has no
  reload of its own, and the view had gained a `reload()` method, so its
  `reload-query` step reloaded the query. The reload is now the public
  Collection's only (`reloadPublicCollection`). GREEN 551.
- Vue's `useLiveQuery-publication-oracle`: one source write reached a
  synchronous watcher twice after the fields became uncached reads
  (`f24b2c9e9`): a publication set the row ref and then triggered
  `publications`. The rows are now a plain variable that the single trigger
  publishes. GREEN 7.
- Solid's "remounts overlapping row keys when switching collection
  identity": the rows read from the new snapshot before the effect gave each
  row a store, then the store, so a row mounted twice. A read before the
  subscription now brings the stores to the Collection first, which the
  effect reuses, and `state` reads the snapshot. GREEN 44; status laws 499.
- The retention oracle's retirement determinism on Angular and Svelte: a
  survival sample of a Collection that never had a subscriber recorded
  whether it retired, which races core's startup retention and which the law
  does not judge. `main` fixed the same race in #2582 (a sample of a
  Collection that never had a subscriber keeps only its startup-retention
  verdict), and the merge of `main` keeps that fix in place of this branch's.

Decision 19: the status grammar's `reject` step throws an Error, `undefined`
or a plain object, and the lifecycle law requires the first report (a
rejected change or flush, or a throwing read) to be that value, for every
adapter. RED: Vue (5, a `TypeError` for a thrown `undefined`) and Solid (8);
React, Preact, Angular and Svelte pass. Vue now records success and failure
explicitly. Solid's runtime casts a non-Error thrown inside a computation to
`new Error(..., { cause })`, so its change rejects with that Error. Under the
Solid amendment the driver records the report's shape (the thrown value, an
Error caused by it, by another value or by nothing, another value, or no
report), and the check accepts an Error caused by the thrown value only for
a driver that declares `rejectionReport`. Calibrations: an Error caused by
another value, an Error with no cause, and no report fail every driver; an
Error caused by the thrown value fails every driver that does not declare
the wrapper.

Decision 20: the retention grammar changes a controllable binding's input
and unmounts every binding inside the change's `observeNow`, after reading
only its Collection or nothing, before the framework flushes (before
Angular's tick). RED: Vue, Solid, Angular and Svelte, 11 each ("binding 0
exposes another Collection after unmount"); React and Preact do not run it.
Each now freezes the last result it showed with its Collection.

Decision 21 is not applied. Its reference, the unpooled live-query
Collection, delivers a change to every subscriber and then rethrows the
first throw to the writer (`runAllCallbacks`), not as uncaught; in a reload
the throw crashes the live query and rejects the reload. The pooled
partition stops at the first throwing subscriber. "Reported as uncaught" in
the pooled paths only would make pooled and unpooled differ, so the ruling
reaches core Collection behavior. The revised decision 21 moves the whole
question to https://github.com/TanStack/db/issues/2602; this pull request
changes no delivery code for it and adds no throwing-subscriber dimension.

## Code weight

`pnpm size:compare --files` against `c1458a133`, at `a1518a346`, in gzip bytes
of each package's production bundle:

| Package | Base | Head | Change |
| --- | --- | --- | --- |
| `@tanstack/db` | 111583 | 111930 | +347 (all in `query/pooled-live-query.js`) |
| `@tanstack/vue-db` | 1773 | 1879 | +106 |
| `@tanstack/solid-db` | 2665 | 2707 | +42 |
| `@tanstack/angular-db` | 1084 | 1006 | -78 |
| `@tanstack/svelte-db` | 1647 | 1645 | -2 (see below) |

The `app` scenario and every other tree-shaken scenario stay the same: none
of them imports a pooled live query or the four hooks. `size:compare` cannot
build Svelte (`svelte-package` has no `index.html` entry), so the Svelte row
is esbuild's minified `dist/useLiveQuery.svelte.js` before the Svelte
compiler, in gzip -9 bytes.

Core's growth is the pooled view's hold (decisions 13 and 18): the rows it
snapshots when its source fails, the status listener that takes the
snapshot, the status a held view shows, and the changes its own reload
delivers from the held rows to its group's. Folding the `held` getter into
the hold's truthiness and the two revision getters into one helper saved 3
bytes. The reload must deliver changes, because the observer applies a
subscriber's changes to its rows. Delivering a delete for each held row and
then an insert for each current row would be smaller, but it would show
every unchanged row as removed and added again, and no law has judged that.
Vue's growth pays for reads that are true at every point (decision 4), for
the last snapshot after a rejected input (decision 15), and for the freeze
after unmount (decision 16). Angular's observer, subscribed once when it is
built, replaces its detached reads.

## Open

- The remaining gaps are under the allowance of decision 9, in #2590.
- No oracle judges the disabled result types; the removed type tests
  asserted the old ones.

## Limits

One source and one binding that selects team `a`; an on-demand source starts
loading, is marked ready only after its request settles, and binds a
non-reactive unpooled live query; reads before a flush are judged only for
drivers with `synchronousReads`, against the binding's Collection; published
turns are judged only after a reactive input's toggle (a torn first render
turn that the Google review reported for Solid did not reproduce there); no
source step runs between a parameter write and its flush; a pooled binding's
public Collection is judged only as an object; health is judged at settled
reads, not after a cleanup, and the root `error` only once the query is
ready; the value a throw-surface read throws is not judged. Suspense and
DbClient preloads stay with their owners.

## Addendum, 2026-12-17: code weight at the merged head

The merge of `main` moved the merge-base. `pnpm size:compare --files` against
the merge-base `27bb252f9`, at `ac4852d94` (the head that merged as #2591),
in gzip bytes of each package's production bundle:

| Package | Base | Head | Change |
| --- | --- | --- | --- |
| `@tanstack/db` | 111393 | 111851 | +458 (all in `query/pooled-live-query.js`) |
| `@tanstack/vue-db` | 1773 | 1899 | +126 |
| `@tanstack/solid-db` | 2665 | 2751 | +86 |
| `@tanstack/angular-db` | 1084 | 1067 | -17 |
| `@tanstack/svelte-db` | 1642 | 1686 | +44 |

The Svelte row is esbuild's minified `src/useLiveQuery.svelte.ts` at each
commit, before the Svelte compiler, in gzip -9 bytes. The `app` scenario
and every other tree-shaken scenario stay the same.

Since `a1518a346`, Vue also pays for an explicit record of success or
failure, so a callback that throws `undefined` is reported as `undefined`
(decision 19). Decision 20 costs each of the four hooks one `shown`
snapshot, kept with the Collection it belongs to: Angular also keeps its
resolved input and a destroyed flag, and Solid fills its row stores at a
read before its effect subscribes. Core's growth since then is the hold's
own root error and the deletes it delivers at the catch-up.

Open, added the same day: CI on `2f5a5a56d` failed
`sync-metadata-session.persisted-peers-full`, random seed -2011437948 (path
`145:2:3:6:7:8:16:27:…`), outside this branch's code. The exact replay fails
the same way on `main` at `27bb252f9`; it is recorded on #2317, which tracks
the same law.
