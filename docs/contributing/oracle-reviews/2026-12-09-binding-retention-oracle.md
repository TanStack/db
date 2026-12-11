# Binding retention oracle and the first conformance-oracle slice

Branch `test/conformance-lifecycle-oracle` on `origin/main` `37f544e32`.
Reviewed head: the commit that adds this record.

This record holds the ORC-012 evidence for the new oracle
[binding-retention-oracle.ts](../../../packages/db/tests/conformance/binding-retention-oracle.ts),
its registration from each framework's conformance oracle file, and the
Angular fix it found.

## What changed

- The shared suite's six example lifecycle scenarios became one generated
  oracle with four laws (retention policy, release, retirement, no
  publication after unmount). Each framework's
  `conformance-oracle.test.*` file (Svelte's `conformance-oracle.svelte.test.ts`) registers it with that framework's driver
  and a literal `owns` list.
- `registerResultShapeOracle` and `registerWindowHistoryOracle` take
  `{ owns }` and forward it to every `oracleProperty`. Their property ids, run
  budgets, fixed seeds and constructed histories are unchanged; they moved
  from `runSuite` to the framework oracle files.
- Each framework's driver moved to `conformance-driver.*`. The ordinary
  `conformance.*.test.*` file runs the remaining `runSuite` scenarios. Shared
  source Collections come from `conformance/source-handles.ts`.
- `LiveQueryDriver.mountControllable` accepts `gcTime`, which each driver
  passes through the framework's config form.
- Angular's `injectLiveQuery({ params, query, gcTime })` now honours a
  caller `gcTime`.

## Laws and authority

Statements, authority and limits are in the oracle's law block and in each
property's `law`. The adopted law is PR #2172 (decision by Kyle Mathews,
GitHub KyleAMathews, 2026-10-15). The policy meanings come from
`CollectionConfig.gcTime` (packages/db/src/types.ts) and the
`createLiveQueryCollection` `gcTime` option (docs/guides/live-queries.md, 5 s
default).

Decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-09:

1. Angular's reactive `params` form takes a caller `gcTime`, like every other
   adapter's reactive input.
2. Retirement order between Collections is not promised. An adapter-owned
   Collection is judged by the policy it carries when it is released.
3. A disabling policy is judged at a 300 ms horizon, which the law states.

## Reach

Nineteen declared states. Six constructed histories enter them on every
production path. Five fixed histories keep the review and campaign
regressions. Per-framework counts: see "Test runs".

## RED, GREEN and mutants

Production defect (Angular, `packages/angular-db/src/index.ts`):

- RED: on unchanged Angular, the extended oracle failed 10 tests: retention
  policy at `exposed` ("binding 0 exposes the wrong retention policy") and
  retirement at `survival` ("a caller-owned Collection retired before its
  gcTime ended"). The `params` branch called `resolveNext` with the fixed 1 ms
  default.
- GREEN: forwarding `opts.gcTime` passes 127 of 127 binding-retention tests.
  At that commit the full Angular suite passed, 321 tests; "Test runs" gives
  the final counts.
- RED again, with the oracle after the third review round: restore `main`'s
  Angular source and run the Angular registration, then restore the branch:
  `git show origin/main:packages/angular-db/src/index.ts > packages/angular-db/src/index.ts`,
  `cd packages/angular-db && pnpm vitest run tests/conformance-oracle.test.ts -t binding-retention --coverage.enabled=false`,
  `git checkout -- src/index.ts`. Result: 22 of 164 fail, at `exposed`
  ("exposes the wrong retention policy", 9), `survival` ("retired before its
  gcTime ended", 2) and `retirement` ("retired within 300 ms of its release
  although its policy keeps it", 6), including the pooled construction.
- Mutant: `gcTime || DEFAULT_GC_TIME_MS` instead of `??` fails 7 tests
  (retention policy at `exposed`, retirement at `retirement`). The original
  defect is the RED above.

Oracle sensitivity on correct production: Svelte hook mutants, each judged at
its law and checkpoint against unchanged production that passes:

| Mutant (packages/svelte-db/src/useLiveQuery.svelte.ts) | Result |
| --- | --- |
| never dispose the observer on unmount | release, retirement, no publication: 27 failures (first draft) |
| destroy every released Collection after 3 ms | retirement at `survival` |
| destroy after 20 ms | retirement at `survival` and `retirement` |
| destroy a caller-owned Collection at 0.6 of its delay | retirement at `survival` (11) |
| destroy a disabling-policy Collection after 250 ms | retirement at `retirement` (11) |
| raise `gcTime` to 1500 just before release | retention policy at `released` and step checkpoints (21) |
| destroy only a superseded Collection after 3 ms | retirement at `survival` and `retirement` (5) |

Every check branch also has a corrupted-trace calibration, bound to a named
constructed history: 24 named ones after the third review round, plus a
production-throw and a missing-state calibration for each law.

## Review

Four reviews and a code review were evaluated with
`oracles-evaluate-review`. Every item has a disposition. The draft oracle's
gaps that the reviews found, all now closed:

- survival only to half the delay, and a timer armed after settle;
- a 200 ms horizon stated as "never";
- an ordering rule with no authority;
- no caller-owned reconfiguration;
- positive delays only from 50 ms;
- inflated reach;
- no unmount before the first flush;
- no projection;
- no update or delete after unmount;
- one calibration per law.

A 10× random campaign then found a driver race (a 1 ms sample kept for a
Collection that its step did not release). It is fixed and kept as a fixed
history.

Open, with owners:

- writes while mounted belong to the query-results family;
- infinite pages need their own family;
- a getter-swapped supplied Collection and idempotent unmount are design
  questions;
- `oracleProperty` accepts an undefined `owns` (upstream TanStack/oracles).

### CodeRabbit review of `58939ab0c`

Nine findings, all confirmed and fixed in the follow-up commit:

- Each retirement deadline is now judged from the step that released that
  Collection, not from the final unmount. The driver brackets each release
  between the start and end of its step. A
  Collection owed retirement must retire within its delay plus 500 ms of the
  end of its bracket, which is the removed `expectRetired` poll bound. Before
  the fix, a 3 s wait that started after the horizon let a 1,000 ms
  retirement of a 100 ms delay pass. A Collection whose policy keeps it must
  not retire within 300 ms of the start of its bracket. Before the fix, a
  `gcTime: 0` Collection released at a plan change and retired 320 ms later
  failed, because the horizon started at the final unmount. The driver
  records one boolean per Collection, so the trace stays deterministic.
- No publication after unmount compares row values and keyed-state entries,
  not only ids and keys. Two calibrations change only a value, in the rows
  and in the entries. Row values leave out `$collectionId`, which names a
  fresh Collection on every run.
- The multi-binding release state is credited from the `released`
  checkpoint (two or more Collections seen), not from the model.
- React registers binding retention once. The dependency-list registration
  runs the same hook through the same production path, and its four
  retention ids are removed.
- The Angular input oracle releases each history's source Collection after
  the outcome is recorded.
- The docs now list both oracle filename forms and all five fixed histories,
  and this record has the disposition table below.

Mutants of the built core GC timer (`dist/esm/collection/lifecycle.js`,
restored after each run), on Svelte's retirement law:

| Mutant | Result |
| --- | --- |
| a retiring delay fires 700 ms late | 19 tests fail: "did not retire within its delay and 500 ms of its release" |
| a disabling policy retires 250 ms after release | 14 tests fail: "retired within 300 ms of its release although its policy keeps it" |
| a disabling policy retires 320 ms after release | passes, because it is outside the stated 300 ms limit |

Missing-state control (ORC-015): when the multi-binding release state was
never credited, each of the five constructed histories that names it failed
with "did not enter several bindings released in one turn". The control was
on React, for all four laws. The guard-removal mutant `index.ts:M1` still
fails 5 tests of the Angular input oracle after its driver change.

### CI counterexample at `92c1541e8`

Svelte's retirement law failed in CI at fixed seed 2172. The history was
`{"ages":[1],"projected":true,"settled":false,"bindings":[{"form":"callback"},{"form":"config retained","gcTime":54},{"form":"controllable","params":[1]}]}`,
and `b1.0` had retired at its survival sample. The bindings unmount before the
first flush, so Svelte's binding had not subscribed yet.
`CollectionConfig.gcTime` (packages/db/src/types.ts) states that a Collection
whose sync started without a subscriber is collected after the delay, with a
50 ms startup minimum, counted from its sync start; a preload of the ready
Collection restarts that period, and a pending preload holds it. The delay
runs from the last subscriber's leaving only after a subscriber attaches. So the model
owed survival that the contract does not promise. Production was correct.

- RED: a 5 ms synchronous wait before the survival timers are armed in
  unsettled histories models the slower CI schedule. On the parent, Svelte's
  retirement law then fails 4 tests with "a caller-owned Collection retired
  before its gcTime ended". The wait was not committed.
- Fix: the survival sample records whether the Collection had a subscriber
  when it was armed. A settled history owes survival for every caller-owned
  positive delay, as before. An unsettled one owes it only for a Collection
  that had a subscriber. A new calibration on the early-unmount history
  claims a subscribed Collection that retired, and the check rejects it. That
  history's caller delay is now at least 2 ms, so the sample exists.
- GREEN: Svelte's retirement law passes with and without the 5 ms wait.
- Mutant: a core GC timer that fires at 0.6 of the delay still fails 14 of
  Svelte's retirement tests.

### CodeRabbit reviews of `92c1541e8` and `1ad67d78e`

Four findings, all confirmed:

- The record said the retirement deadline runs from the release. The check
  runs it from the end of the releasing step, as the limits say. The wording
  now matches.
- The pinned framework checks a builder's `enters` only for its seeded
  construction. Each builder's output, generated or shrunk, now carries its
  named states in a `WeakMap`, and every law's check requires them from the
  trace's reach after the law's own verdict. A calibration per law drops the
  observed releases of the early-unmount history and must fail. Missing-state
  control: when the trace never credits the multi-binding release state,
  Svelte's release law fails 17 tests with "constructed history did not enter
  several bindings released in one turn", from generated runs too.
- The coverage map now names the preload and pending-preload exceptions to
  "counted from its sync start".
- The narrowed survival check had dropped the startup retention that
  `CollectionConfig.gcTime` still promises a Collection that never had a
  subscriber: `max(gcTime, 50 ms)` from its sync start. The survival sample now
  records, for such a Collection, whether it was still live 1 ms before
  `max(delay, 50 ms)` after the start of the mount. No sync start precedes the
  mount, so the bound is conservative. A calibration claims a startup
  retirement. RED: a built-core mutant that collects a Collection 3 ms into
  its startup grace passes Svelte's retirement law at `1ad67d78e` (35 of 35).
  GREEN: production passes, and the mutant fails 6 tests with "never had a
  subscriber and retired before its startup retention ended".

### Three oracle reviews of `23634261c`

Three `oracles-review` subagents read the shared binding-retention oracle,
the Angular adapter, and the conversion across the six adapters. They raised
28 items: 22 fixed in `c9505f4ea`, 1 refuted, 1 duplicate, and 4 left open
as follow-ups (a publish retracted within the write turn, a shared result
surface for the drivers, duplicated ordinary scope tests that `main` already
has, and the wall time of driving each history once per law).

- A pooled Angular `params` view that drops the caller `gcTime` (`pool ?
  undefined : opts.gcTime`) passed all 410 Angular tests. The grammar now
  has a pooled controllable form: it passes `pooledLiveQueries` and filters
  by an equal age, so a shared partition serves it. A sixth construction,
  "pooled caller policies across a plan change", enters a new state, "pooled
  binding with caller gcTime". The hand mutant fails 9 tests. A built-core
  mutant that drops the caller `gcTime` from every pooled view fails 9
  Svelte tests, so the history reaches the pooled branch.
- The early-unmount construction named the multi-binding release state,
  which a correct adapter that exposes nothing before its first flush cannot
  enter. It no longer names it; the missing-state calibration now runs on a
  settled construction.
- New calibrations cover the step policy, the step label, the rows before
  unmount, the pooled policy, and a settled survival sample without a
  subscriber. That sample is now a retirement violation, because it proves
  nothing.
- The law statements now say what the histories cover. A settled binding's
  last rows match its input. Retirement comes after the delay ends, and the
  500 ms is a test bound. The horizon boundary is "300 ms or more". The
  limits name the preload and transaction holds and their owner
  (`collection-gc-retention-oracle.ts`), the sync-start premise, and whole
  millisecond delays.
- The input-boundary oracle's header said "rows" where the law says
  "reads". Its builders now keep the generated input, and it adds disabled
  query functions and disabled `params` configs.
- The replay test now checks that each adapter's conformance oracle file
  calls `registerBindingRetentionOracle`. With Vue's call removed, it fails.
- The Svelte DbClient controllable driver throws if it is given options it
  cannot pass.

## ORC requirement disposition

| Requirement | Outcome |
| --- | --- |
| ORC-001 contract authority and limits | Met. Each law has a statement, an authority (PR #2172, `CollectionConfig.gcTime`, the live-query guide, and decisions 1 to 3) and limits, in the law block and in each `oracleProperty`. |
| ORC-002 independent judgment | Met. The model reads only the history. It shares no helper with the adapters or core. |
| ORC-003 distinguishable responsibilities | Met. The contract, grammar, model, driver, checks, calibrations and registration are separate sections of the oracle file. |
| ORC-004 grammar controls | Met. The grammar has 1 to 4 bindings of every input form, the caller `gcTime` classes, parameter sequences, projection, and an unmount before the first flush. "Reach" lists the states. |
| ORC-005 production path and observation | Met. Each framework's real hook runs through its conformance driver. The trace has only public observations. React and Preact read a frozen result after unmount, which is a stated limit. |
| ORC-006 checker calibration | Met. Every check branch has a corrupted-trace calibration, including the two new value-only calibrations, and every law rejects a production throw. |
| ORC-007 fixed and random campaigns, replay | Met. There are fixed-seed and random campaigns, and the five fixed histories run through the same driver. The replay manifest and `oracle-replay.test.ts` name each driver's owner. |
| ORC-008 stateful-model minimality | Met. The model keeps one label per exposed Collection and the threshold of each binding. |
| ORC-009 vocabulary mapping | Met. The model uses the glossary terms release, retirement and retention policy. It defines the label abstraction in its prose. |
| ORC-010 failure fidelity and cleanup | Met. Each binding-retention history stops its listeners in `finally`. The Angular input oracle records the outcome before it releases the source. A cleanup failure fails the run and cannot replace the recorded outcome. |
| ORC-011 second formulation | Not applicable. No reviewer named a shared-fault hypothesis that a second formulation could distinguish. |
| ORC-012 review evidence | This record, tied to the branch head. |
| ORC-013 distinguishing witness for a boundary law | Met for the 300 ms horizon and the retirement deadline. The 250 ms and 320 ms mutants are on opposite sides of the horizon, and the 700 ms late mutant breaks the deadline. Caller delays from 1 to 150 ms and the disabling values cover the `gcTime` boundary. |
| ORC-014 controlled-premise handoff | Not applicable. No controlled provider supplies a premise. The source is a real local Collection, and the claim is limited to it. |
| ORC-015 declared reach | Met. There are nineteen declared states and six constructed builders, and each builder returns a fresh object. Each builder's generated outputs are checked against its named states through the trace, and the missing-state controls above show that a construction that omits a named state fails, seeded or generated. A trace, not the model, credits the multi-binding release state. |
| ORC-016 law-only oracle files | Met. The oracle files register only `oracleProperty`, and the fixed histories carry no expected answers. The `oracle/` lint rules pass. |

## Angular input boundary and the gap check

The first gap check to own Angular's `injectLiveQuery` (after-run
`a29064432a1e`) found gaps that no reviewer had reported. Results:

- Production errors are observations. The binding-retention driver records a
  production throw as `production error`, and every law rejects it, each
  with a calibration. Crash mutant `index.ts:M9` (`isCollection(opts)` forced
  true) was a crash before. It now fails all four laws at `production error`
  (87 tests).
- New oracle
  [inject-input-oracle.test.ts](../../../packages/angular-db/tests/inject-input-oracle.test.ts),
  decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09. Production
  passes, 37 tests. Each mutant fails its law at `outcome`:
  - `index.ts:M1`, `assertInInjectionContext` removed: the injection-context
    law, 5 tests;
  - `index.ts:M18`, the config check forced true: the invalid-input law, 7
    tests;
  - `index.ts:M21`, the config check's `&&` changed to `||`: the
    invalid-input law, 7 tests.
- Framework bug,
  [TanStack/oracles#430](https://github.com/TanStack/oracles/issues/430):
  after the first mutant in a reused context, `capture-setup.mjs` deletes
  the globals that externalized Angular modules installed at load.
  `vi.resetModules()` does not reload those modules. Reproduction with
  `--only index.ts:M2,M3,M4,M6`: M2 is killed, and M3, M4 and M6 fail with
  `ngDevMode is not defined`, with both pools. Three setup-file workarounds
  failed, and none is kept. In the final runs, 93 of 120 mutants cannot be
  judged until it is fixed.

Allowance (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-09),
tracked in [#2553](https://github.com/TanStack/db/issues/2553): this pull
request ships with the remaining anchored `injectLiveQuery` gaps listed
in "Gap reports". In the final runs they are 93 mutants that the gap runner
cannot judge and three survivors, which belong to the status-flag and pooling
family conversions:

- `index.ts:M57`: an idle supplied Collection reads as `disabled`;
- `index.ts:M76`: a data read before the first effect;
- `index.ts:M109`: a disabled query's `isReady`.

An earlier run (`a29064432a1e`) also reported `index.ts:M5` (`pool` dropped)
and `index.ts:M117` (`isCleanedUp`) as survivors. In the final runs both are
setup errors under TanStack/oracles#430, so they stay in the same allowance.

Third review round, at `c9505f4ea`, Classic Arca, seed 2541: the full
Angular report `72e55ccc2f73` again has 24 killed, 93 setup errors and the
survivors M57, M76 and M109. Each `resolveNext` mutant was also judged in its
own run (`--contexts 1 --only index.ts:<M>`): M2, M3, M4, M6 and M7 are
killed; M5 and M8 still fail setup with `ngDevMode is not defined`. With
M5's edit applied by hand, the whole Angular suite fails only two ordinary
tests (`pooled-param-change` and "pools a reactive params query only when it
passes pooledLiveQueries"): no oracle observes pool sharing, so M5 belongs to
the pooling family conversion under this allowance.

## Limits

The oracle's `limits` apply. A disabling policy is observed for 300 ms.
React and Preact cannot re-render an unmounted hook, so there the
no-publication result is frozen and the release law carries the subscription
evidence.

## Test runs

Final tree, Arclet `conf-gaps-2541`, `vitest run --coverage.enabled=false`:

| Package | conformance-oracle | ordinary conformance |
| --- | ---: | ---: |
| react-db | 1084 passed | 215 passed |
| preact-db | 343 passed | 105 passed |
| solid-db | 261 passed | 76 passed |
| vue-db | 261 passed | 112 passed |
| angular-db | 261 passed (full suite: 361 passed, 1 todo) | 67 passed |
| svelte-db | 399 passed | 109 passed |
| db (oracle-replay, conformance-registration) | 158 passed | |

After the CodeRabbit fixes, the same files on the laptop
(`vitest run tests/conformance-oracle --coverage.enabled=false`, with Angular's
`tests/inject-input-oracle` too):

| Package | conformance-oracle |
| --- | ---: |
| react-db | 955 passed (binding retention registers once) |
| preact-db | 349 passed |
| solid-db | 267 passed |
| vue-db | 267 passed |
| angular-db | 304 passed (with the input oracle) |
| svelte-db | 405 passed |
| db (`oracle-replay.test.ts`, `tests/conformance`) | 532 passed |

Every declared state is required. A campaign fails when a constructed history
misses a state it names, and all campaigns passed on every production path.
Sample random-campaign reach for the release law (one run, generated unit
only). The states are in alphabetical order: callback binding; caller gcTime
0; caller-owned changed plan release; changed plan release; config with
undefined gcTime; config without gcTime; disabled input release; enable after
disabled; negative caller gcTime; non-finite caller gcTime; positive caller
gcTime; projected rows; several bindings released in one turn; supplied
disabling; supplied positive; supplied default; unchanged input retained;
unmount before the first flush.

| Package | Counts |
| --- | --- |
| angular-db | 2 1 3 0 2 1 1 1 1 3 1 5 6 0 1 2 1 4 |
| preact-db | 0 0 0 0 0 0 0 0 1 0 1 5 5 0 0 0 1 9 |
| react-db | 2 0 1 0 0 1 0 1 0 1 4 3 7 0 1 1 1 5 |
| solid-db | 1 2 3 0 1 0 1 0 2 3 2 5 8 1 1 0 0 6 |
| svelte-db | 2 1 0 1 1 2 0 0 1 1 4 5 10 1 2 0 1 5 |
| vue-db | 0 2 1 0 3 1 1 1 3 2 1 6 8 2 1 0 1 5 |

A 10× retirement campaign on Svelte (`TANSTACK_DB_ORACLE_RUNS_MULTIPLIER=10`)
passed after the driver-race fix.

After the third review round, on the laptop
(`vitest run <conformance oracle file> -t binding-retention --coverage.enabled=false`):
164 binding-retention tests pass in each of the six adapters. Angular's
`inject-input-oracle.test.ts` passes 37 tests, and db's `oracle-replay.test.ts`
with `tests/conformance` passes 532. The gap runs' baselines below pass every
oracle file that passes on `main`.

## Gap reports

Before: `origin/main` `37f544e32`. After: this branch at `1ad67d78e`, rerun
after the CodeRabbit fixes. The last commit, `9635259d1`, only adds checks
and relaxes none, so its kills can only equal or exceed these. Both use seed
2541, two contexts, and 300000 ms limits:

```sh
pnpm gap-report --package packages/<adapter> --source <hook source> --seed 2541 --contexts 2 \
  --first-limit 300000 --hang-limit 300000 --mutant-limit 300000
```

Comparisons are by stable mutant key. A conversion must keep every kill the
before-run had.

| Package | Before run | After run | Before outcomes | After outcomes | Shared keys | Lost kills | Gained kills |
| --- | --- | --- | --- | --- | ---: | ---: | ---: |
| svelte-db | `b86816cc934c` | `6fb0bc7776f2` | crashed 9, killed 91, survived 49, unreached 12 | crashed 1, killed 105, survived 46, unreached 9 | 161 | 0 | 14 |
| preact-db | `35002b00858d` (provisional) | `bce59cac32dd` (provisional) | blocked 1, crashed 20, killed 18, survived 13 | blocked 1, killed 41, survived 10 | 52 | 0 | 23 |
| solid-db | `02ac2a266e26` | `29310619aa3a` | crashed 33, killed 36, survived 76, unreached 49 | crashed 1, killed 98, setup-error 1, survived 77, unreached 17 | 194 | 0 | 62 |
| vue-db | `7e9abb5c962e` | `c9c7f84f1e65` | crashed 18, killed 14, survived 60, unreached 13 | crashed 2, killed 66, survived 33, unreached 4 | 105 | 0 | 52 |
| angular-db | refused: no owner on main | `a94c471d0177` | none owned | killed 24, setup-error 93, survived 3 | — | 0 | — |
| react-db | `10b76a60d81d` (provisional) | `77349ae8a626` (provisional) | blocked 32, crashed 6, killed 101, survived 103, timeout 2 | blocked 32, crashed 5, killed 101, survived 104, timeout 2 | 244 | 0 (see below) | 1 |

The run ids hash each package's own inputs, so Svelte, Preact, Solid and
Vue keep the ids of their earlier after-runs. Their outcomes match those
runs mutant for mutant. Angular's id changed because its input oracle
changed; its outcomes did not.

React kept 101 kills. `useLiveQuery.ts:M135` (`if (inputIsCollection)`
forced false) went from crashed to killed. `useLiveQuery.ts:M85` in
`prepareDerivedQuery` (`profiler.maxMs` set to `undefined`) went from killed
to survived. Its before-run killer was `react.cache-first-registration`, a
file this branch does not change, and `src` is unchanged. The mutant fails
only when the derived-identity hot-path warning fires, and that warning
fires on wall-clock thresholds, once per call site. Run alone with
`--only useLiveQuery.ts:M85`, it survived 3 of 3 times at `37f544e32` and
3 of 3 times at `1ad67d78e`. The killer file alone, on the laptop, passes all
1153 tests against it. The before-run kill was a timing accident on a busy
host, not a kill that this branch lost. The mutant is an open gap on `main`
in a function that this pull request does not change.

Third review round, at `c9505f4ea` on Classic Arca, with the same command:
no adapter lost a kill against the `1ad67d78e` runs. The pooled form changes
the generated histories for every seed. Svelte, Solid, Vue and Preact match
those runs mutant for mutant (Preact's one `blocked` mutant, M49, now
survives). Angular's run `72e55ccc2f73` matches too. React run `77349ae8a626`
gains `useLiveQuery.ts:M197` (102 killed), and M85 stays the timing gap
described above.

The provisional runs come from oracle files that already fail on `main`
under the gap runner. `bound-schema-options-oracle` fails every test with
"Invalid source for live query … not a Collection" in Preact and React.
Three React files fail outside their tests with `Digest already called`.
This branch does not touch them. Solid's one `setup-error` (`M61`, removing
`releaseLocalWait()`) is a harness cleanup refusal ("Cannot clean up
collection … while 1 live query … read it"), not a framework bug.

### Angular `src/index.ts` anchored gaps (final run `b6ccfd959e26`, seed 2541)

Allowance: decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09. Survivors are owned by the status-flag family (M57, M109) and by a pre-effect read cut (M76). Every setup-error waits on TanStack/oracles#430. Which mutants are blocked depends on batch order. M5 and M117 survived in the earlier run and are blocked in this one. The hand mutants M1, M18 and M21 (see above) are killed by the input-boundary oracle when run alone, but the batch can still block them.

| Mutant | Function | Outcome | Stable key |
| --- | --- | --- | --- |
| M1 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:delete-call:assertInInjectionContext ( injectLiveQuery )` |
| M2 | resolveNext | setup-error | `src/index.ts#resolveNext:value-undefined:const resolveNext = ( value : unknown , pool ? : PooledLiveQueries , gcTime ? : number , ) => ( previousCollection = resolveLiveQueryValue ( value , { gcTime : gcTime ?? DEFAULT_GC_TIME_MS , pool , previousCollection , windowOwner : resolveNext , onWindowChange : ( move ) => { pendingWindow = move } , } ) )` |
| M3 | resolveNext | setup-error | `src/index.ts#resolveNext:field-drop:const resolveNext = ( value : unknown , pool ? : PooledLiveQueries , gcTime ? : number , ) => ( previousCollection = resolveLiveQueryValue ( value , { gcTime : gcTime ?? DEFAULT_GC_TIME_MS , pool , previousCollection , windowOwner : resolveNext , onWindowChange : ( move ) => { pendingWindow = move } , } ) )` |
| M4 | resolveNext | setup-error | `src/index.ts#resolveNext:binary-swap:const resolveNext = ( value : unknown , pool ? : PooledLiveQueries , gcTime ? : number , ) => ( previousCollection = resolveLiveQueryValue ( value , { gcTime : gcTime ?? DEFAULT_GC_TIME_MS , pool , previousCollection , windowOwner : resolveNext , onWindowChange : ( move ) => { pendingWindow = move } , } ) )` |
| M5 | resolveNext | setup-error | `src/index.ts#resolveNext:field-drop:const resolveNext = ( value : unknown , pool ? : PooledLiveQueries , gcTime ? : number , ) => ( previousCollection = resolveLiveQueryValue ( value , { gcTime : gcTime ?? DEFAULT_GC_TIME_MS , pool , previousCollection , windowOwner : resolveNext , onWindowChange : ( move ) => { pendingWindow = move } , } ) )~2` |
| M6 | resolveNext | setup-error | `src/index.ts#resolveNext:field-drop:const resolveNext = ( value : unknown , pool ? : PooledLiveQueries , gcTime ? : number , ) => ( previousCollection = resolveLiveQueryValue ( value , { gcTime : gcTime ?? DEFAULT_GC_TIME_MS , pool , previousCollection , windowOwner : resolveNext , onWindowChange : ( move ) => { pendingWindow = move } , } ) )~3` |
| M7 | resolveNext | setup-error | `src/index.ts#resolveNext:field-drop:const resolveNext = ( value : unknown , pool ? : PooledLiveQueries , gcTime ? : number , ) => ( previousCollection = resolveLiveQueryValue ( value , { gcTime : gcTime ?? DEFAULT_GC_TIME_MS , pool , previousCollection , windowOwner : resolveNext , onWindowChange : ( move ) => { pendingWindow = move } , } ) )~4` |
| M8 | onWindowChange | setup-error | `src/index.ts#onWindowChange:field-drop:const resolveNext = ( value : unknown , pool ? : PooledLiveQueries , gcTime ? : number , ) => ( previousCollection = resolveLiveQueryValue ( value , { gcTime : gcTime ?? DEFAULT_GC_TIME_MS , pool , previousCollection , windowOwner : resolveNext , onWindowChange : ( move ) => { pendingWindow = move } , } ) )` |
| M10 | resolveInput | setup-error | `src/index.ts#resolveInput:if-false:if ( isCollection ( opts ) ) { previousCollection = null return opts }` |
| M11 | resolveInput | setup-error | `src/index.ts#resolveInput:value-undefined:if ( isCollection ( opts ) ) { previousCollection = null return opts }` |
| M12 | resolveInput | setup-error | `src/index.ts#resolveInput:return-undefined:return opts` |
| M14 | resolveInput | setup-error | `src/index.ts#resolveInput:if-false:if ( typeof opts === `function` ) { return resolveNext ( opts ) }` |
| M15 | resolveInput | setup-error | `src/index.ts#resolveInput:binary-swap:if ( typeof opts === `function` ) { return resolveNext ( opts ) }` |
| M16 | resolveInput | setup-error | `src/index.ts#resolveInput:return-undefined:return resolveNext ( opts )` |
| M18 | resolveInput | setup-error | `src/index.ts#resolveInput:if-true:if ( opts && typeof opts === `object` && typeof opts . query === `function` ) { if ( typeof opts . params === `function` ) { const pool = configPool ( opts ) return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , ) } return resolveNext ( opts ) }` |
| M19 | resolveInput | setup-error | `src/index.ts#resolveInput:if-false:if ( opts && typeof opts === `object` && typeof opts . query === `function` ) { if ( typeof opts . params === `function` ) { const pool = configPool ( opts ) return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , ) } return resolveNext ( opts ) }` |
| M20 | resolveInput | setup-error | `src/index.ts#resolveInput:binary-swap:if ( opts && typeof opts === `object` && typeof opts . query === `function` ) { if ( typeof opts . params === `function` ) { const pool = configPool ( opts ) return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , ) } return resolveNext ( opts ) }` |
| M21 | resolveInput | setup-error | `src/index.ts#resolveInput:binary-swap:if ( opts && typeof opts === `object` && typeof opts . query === `function` ) { if ( typeof opts . params === `function` ) { const pool = configPool ( opts ) return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , ) } return resolveNext ( opts ) }~2` |
| M22 | resolveInput | setup-error | `src/index.ts#resolveInput:binary-swap:if ( opts && typeof opts === `object` && typeof opts . query === `function` ) { if ( typeof opts . params === `function` ) { const pool = configPool ( opts ) return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , ) } return resolveNext ( opts ) }~3` |
| M23 | resolveInput | setup-error | `src/index.ts#resolveInput:binary-swap:if ( opts && typeof opts === `object` && typeof opts . query === `function` ) { if ( typeof opts . params === `function` ) { const pool = configPool ( opts ) return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , ) } return resolveNext ( opts ) }~4` |
| M24 | resolveInput | setup-error | `src/index.ts#resolveInput:if-true:if ( typeof opts . params === `function` ) { const pool = configPool ( opts ) return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , ) }` |
| M26 | resolveInput | setup-error | `src/index.ts#resolveInput:binary-swap:if ( typeof opts . params === `function` ) { const pool = configPool ( opts ) return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , ) }` |
| M27 | resolveInput | setup-error | `src/index.ts#resolveInput:value-undefined:const pool = configPool ( opts )` |
| M28 | resolveInput | setup-error | `src/index.ts#resolveInput:return-undefined:return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , )` |
| M30 | resolveInput | setup-error | `src/index.ts#resolveInput:value-undefined:return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , )~2` |
| M31 | resolveInput | setup-error | `src/index.ts#resolveInput:field-drop:return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , )` |
| M32 | resolveInput | setup-error | `src/index.ts#resolveInput:value-undefined:return resolveNext ( ( q : InitialQueryBuilder ) => opts . query ( { params : opts . params ( ) , q } ) , pool , opts . gcTime , )~3` |
| M34 | resolveInput | setup-error | `src/index.ts#resolveInput:return-undefined:return resolveNext ( opts )~2` |
| M35 | resolveInput | setup-error | `src/index.ts#resolveInput:value-undefined:return resolveNext ( opts )~2` |
| M36 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const resolved = computed < { collection : ReturnType < typeof resolveLiveQueryValue > move : ( ( ) => void ) \| undefined } > ( ( ) => { pendingWindow = undefined const collection = resolveInput ( ) return { collection , move : pendingWindow } } )` |
| M38 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:return-undefined:return { collection , move : pendingWindow }` |
| M39 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { collection , move : pendingWindow }` |
| M40 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { collection , move : pendingWindow }~2` |
| M42 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:delete-call:effect ( ( ) => { const { move } = resolved ( ) untracked ( ( ) => move ?. ( ) ) } )` |
| M43 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const { move } = resolved ( )` |
| M44 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:delete-call:untracked ( ( ) => move ?. ( ) )` |
| M46 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const snapshot = signal < LiveQuerySnapshot < any , string \| number > \| null > ( null )` |
| M47 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const state = computed ( ( ) => ( snapshot ( ) ?. state ?? new Map ( ) ) as Map < string \| number , any > , )` |
| M48 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:binary-swap:const state = computed ( ( ) => ( snapshot ( ) ?. state ?? new Map ( ) ) as Map < string \| number , any > , )` |
| M50 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const status = computed ( ( ) => { const value = snapshot ( ) ?. status ?? `idle` return value === `idle` && ! collection ( ) ? `disabled` : value } )` |
| M51 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:binary-swap:const value = snapshot ( ) ?. status ?? `idle`` |
| M52 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:optional-chain:const value = snapshot ( ) ?. status ?? `idle`` |
| M54 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:binary-swap:return value === `idle` && ! collection ( ) ? `disabled` : value` |
| M55 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:binary-swap:return value === `idle` && ! collection ( ) ? `disabled` : value~2` |
| M56 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:drop-not:return value === `idle` && ! collection ( ) ? `disabled` : value` |
| M57 | injectLiveQuery | survived | `src/index.ts#injectLiveQuery:value-undefined:return value === `idle` && ! collection ( ) ? `disabled` : value` |
| M58 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const health = computed ( ( ) => snapshot ( ) ?. health )` |
| M59 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:optional-chain:const health = computed ( ( ) => snapshot ( ) ?. health )` |
| M60 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const flags = computed ( ( ) => getLiveQueryStatusFlags ( status ( ) as CollectionStatus , health ( ) ) , )` |
| M62 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const flags = computed ( ( ) => getLiveQueryStatusFlags ( status ( ) as CollectionStatus , health ( ) ) , )~3` |
| M63 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const flags = computed ( ( ) => getLiveQueryStatusFlags ( status ( ) as CollectionStatus , health ( ) ) , )~4` |
| M64 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const data = computed ( ( ) => { const currentCollection = collection ( ) const currentSnapshot = snapshot ( ) if ( currentSnapshot && currentSnapshot . collection === getPublicCollection ( currentCollection ) ) return currentSnapshot . data const rows = Array . from ( currentSnapshot ?. state ?. values ( ) ?? [ ] ) return currentCollection && isSingleResultCollection ( currentCollection ) ? rows [ 0 ] : rows } )` |
| M66 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const currentSnapshot = snapshot ( )` |
| M67 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:if-true:if ( currentSnapshot && currentSnapshot . collection === getPublicCollection ( currentCollection ) ) return currentSnapshot . data` |
| M68 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:if-false:if ( currentSnapshot && currentSnapshot . collection === getPublicCollection ( currentCollection ) ) return currentSnapshot . data` |
| M70 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:binary-swap:if ( currentSnapshot && currentSnapshot . collection === getPublicCollection ( currentCollection ) ) return currentSnapshot . data~2` |
| M71 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:if ( currentSnapshot && currentSnapshot . collection === getPublicCollection ( currentCollection ) ) return currentSnapshot . data` |
| M72 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:return-undefined:return currentSnapshot . data` |
| M74 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:binary-swap:const rows = Array . from ( currentSnapshot ?. state ?. values ( ) ?? [ ] )` |
| M75 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const rows = Array . from ( currentSnapshot ?. state ?. values ( ) ?? [ ] )~2` |
| M76 | injectLiveQuery | survived | `src/index.ts#injectLiveQuery:optional-chain:const rows = Array . from ( currentSnapshot ?. state ?. values ( ) ?? [ ] )` |
| M78 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:return-undefined:return currentCollection && isSingleResultCollection ( currentCollection ) ? rows [ 0 ] : rows` |
| M79 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:binary-swap:return currentCollection && isSingleResultCollection ( currentCollection ) ? rows [ 0 ] : rows` |
| M80 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:return currentCollection && isSingleResultCollection ( currentCollection ) ? rows [ 0 ] : rows` |
| M82 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const currentCollection = collection ( )~2` |
| M83 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:if-true:if ( ! currentCollection ) { snapshot . set ( null ) return }` |
| M84 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:if-false:if ( ! currentCollection ) { snapshot . set ( null ) return }` |
| M86 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:delete-call:snapshot . set ( null )` |
| M87 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:const observer = createLiveQueryObserver ( currentCollection , { mode : `wholesale` , } )` |
| M88 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:const observer = createLiveQueryObserver ( currentCollection , { mode : `wholesale` , } )` |
| M90 | syncSnapshot | setup-error | `src/index.ts#syncSnapshot:value-undefined:const syncSnapshot = ( ) => snapshot . set ( observer . getSnapshot ( ) )~2` |
| M91 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:delete-call:observer . subscribe ( syncSnapshot )` |
| M92 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:delete-call:syncSnapshot ( )` |
| M94 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:onCleanup ( ( ) => observer . dispose ( ) )` |
| M95 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:return-undefined:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }` |
| M96 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }` |
| M98 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~3` |
| M99 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }` |
| M100 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~2` |
| M102 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~4` |
| M103 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~5` |
| M104 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~4` |
| M106 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~5` |
| M107 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:binary-swap:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }` |
| M108 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:binary-swap:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~2` |
| M109 | injectLiveQuery | survived | `src/index.ts#injectLiveQuery:value-undefined:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~6` |
| M110 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~7` |
| M111 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~7` |
| M112 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~8` |
| M114 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~9` |
| M115 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~9` |
| M116 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~10` |
| M117 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~10` |
| M118 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~11` |
| M119 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:value-undefined:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~11` |
| M120 | injectLiveQuery | setup-error | `src/index.ts#injectLiveQuery:field-drop:return { state , data , collection : computed ( ( ) => getPublicCollection ( collection ( ) ) , ) as Signal < any > , status , isLoading : computed ( ( ) => flags ( ) . isLoading ) , isReady : computed ( ( ) => flags ( ) . isReady \|\| status ( ) === `disabled` ) , isIdle : computed ( ( ) => flags ( ) . isIdle ) , isLoadingError : computed ( ( ) => flags ( ) . isLoadingError ) , isCrashed : computed ( ( ) => flags ( ) . isCrashed ) , isCleanedUp : computed ( ( ) => flags ( ) . isCleanedUp ) , isSyncError : computed ( ( ) => flags ( ) . isSyncError ) , health , }~12` |
