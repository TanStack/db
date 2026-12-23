# Pooling oracle: the second conformance-oracle slice

This record covers the pooling slice of the move of the shared conformance
suite to `oracleProperty` (#2541), on the branch
`test/conformance-pooling-oracle`, and the review of its first head,
`f4f56716c`. The corporate npm proxy could not install `main`'s lockfile on
the laptop or on an Arclet, so the local RED, GREEN, mutant and gap runs below
used an earlier `@tanstack/oracles` build of the worktree, not the pinned
0.0.6. CI on `8c598e063` is the GREEN on 0.0.6: the `frameworks`, `db-1` to
`db-3`, `db-replay`, `lint-rules` and unit-test ratchet jobs pass. Kyle
Mathews decided on 2026-12-11 that this CI GREEN is sufficient, and the local
RED and mutant results stay as evidence from the earlier build.

## What changed

- `packages/db/tests/conformance/pooling-oracle.ts` replaces five suite
  scenarios (`eq-filter-rows`, `eq-filter-peers`, `pool-opt-in`,
  `pooled-param-change`, `invalid-pool`) with four laws, registered with each
  framework's driver and hook in the six `conformance-oracle` files.
- `packages/db/tests/live-query-pool-config-oracle.test.ts` is a new core
  oracle. It judges the pool value and sharing rules at
  `prepareLiveQueryValue` and `resolveLiveQueryValue`, and owns `configPool`
  and `pooledLiveQueries`.
- `configPool` now accepts only the registered `pooledLiveQueries` value. It
  asks a `WeakSet` in `query/live/internal.ts`, which only
  `pooled-live-query.ts` fills, so the check bundles no pooling code.
- `publication-log.ts` keeps each keyed-state entry's key, and records a turn
  without a map as `null`. Only the pooling oracle reads it.
- `trace-edits.ts` holds the `corruptAt` helper that the binding retention
  and pooling oracles share.
- The replay manifest takes the framework drivers from one owner table and a
  list of families; the replay routes oracle has a pooling row, and a family
  with laws is routed by its row.
- The live-queries guide says a pooled config may also hold the hook's
  `queryKey`.

## Laws and authority

- Pool sharing: at every settled checkpoint, the source has one subscriber
  per set of equality fields among the bindings whose config passes
  `pooledLiveQueries` beside nothing but `query`, `pool`, `gcTime` and the
  hook's `queryKey`, plus one per other binding, and none within 500 ms after
  every binding unmounts.
- Pooled rows: each binding, pooled or not, publishes in `data` an array of
  the rows its equality filter selects, with their values, in key order, and
  in `state` a Map from each row's key to that row, with status `ready`, as
  one or two writes in a turn move rows between groups.
- Group switch: from mount, and after each parameter change, every value a
  reactive binding, pooled or not, publishes at the end of a turn holds only
  rows its current equality values select, each once, or none while it
  loads, and its last value holds exactly those rows.
- Pool option boundary: every `pool` value other than `pooledLiveQueries` or
  `undefined`, a copy spread from it included, rejects with
  `InvalidPoolOptionError` by the first read, in six config and reactive
  forms.

Authorities: `contract.ts` (`features.pooledEqFilters`, `ConformanceResult`,
the reactive swap rule), the live-queries guide's pooling section,
docs/errors.md Error 251, AGENTS.md's fail-fast rule, and these decisions by
Kyle Mathews (GitHub KyleAMathews), 2026-12-11:

1. A copy of `pooledLiveQueries` is not `pooledLiveQueries` and rejects; the
   fix is a check in production, not a narrower law.
2. The group-switch law holds for pooled and unpooled reactive bindings on
   every adapter.
3. The sharing law takes the guide's rule: a pooled config holds only
   `query`, `pool` and `gcTime`; any other option, an explicitly `undefined`
   one included, compiles its own Collection.
4. A `queryKey`, which the hook consumes, does not stop a config from
   pooling.

## Reach

The pooling grammar mounts one to six bindings over up to five rows and
applies up to six steps. Four constructed histories, each built in front of
the generated history, enter all eighteen declared states in every campaign;
one fixed history keeps the removed `eq-filter-rows` and `eq-filter-peers`
shapes. Generated reach for Vue's sharing law, seed 2541: callback binding
17, unpooled config binding 15, pool given as undefined 14, unpooled beside
pooled 13, pool beside gcTime 9, pool beside queryKey 5, two writes in one
turn 4, insert into a partition group 3, pooled equality partitions 2,
pool beside another option 1, row enters and row leaves a partition group 1
each, delete from a partition group 1; the random seed also reached pooled
switch drops a row 2 and unpooled switch drops a row 1. The states that
generated histories seldom enter (pooled peers in one partition group, a
lower key joining above a higher one, switches that drop a row) are entered
by construction in every campaign. The boundary grammar's seed-2541 campaign
reached boolean pool 6, look-alike pool 4, other invalid pool 15, disabled
query 11, reactive query 9 and pool beside another option 6, with the twelve
boolean cases as fixed histories. The core oracle runs its whole product of
54 cases.

## RED, GREEN and mutants

- RED, on unchanged production with the extended oracle: Vue 11, React 13,
  Preact 13, Solid 13, Svelte 13 and Angular 12 failures, every one a
  look-alike pool that the method check accepted.
- GREEN: every adapter's conformance oracle file passes in full (Vue,
  Solid and Angular 435, Preact 517, Svelte 573, React 1123 tests), with 145
  pooling tests each; the core pool config oracle passes 117 of 117; the
  replay and replay routes tests pass 2168 of 2168.
- A first fix marked `pooledLiveQueries` with a symbol property. The core
  oracle rejected it on its first run: a copy spread from
  `pooledLiveQueries` copies the symbol. The `WeakSet` check replaced it.
- Authored mutants, each killed by the law its recorded kill belongs to:
  pooling every query by default (sharing, 17 Vue tests); a pooled identity
  that ignores literal values (rows and switch, 18 React tests); Angular's
  `params` form dropping `pool` (sharing, 13); Angular treating
  `pool: false` as "cannot pool" (boundary, 6); no `pool` check in core's
  two readers (boundary, 34 Vue tests); the method check (boundary, 13 Vue
  tests); a partition that ignores a row's previous group (rows, 17 Solid
  tests).
- The survivors of core's first gap check in `configPool` and
  `pooledLiveQueries` (never reject, never pool, the mark's checks, a dropped
  or flipped mark, a dropped `createPooledLiveQuery`) each failed Vue's
  pooling oracle (12 to 94 tests).

## Review

Phase 1 of prep-pr ran independent reviews from three model families on
`f4f56716c`: Claude (the code-review skill at high effort, and Fable 5.2 with
the oracle-review skill), OpenAI (GPT-6.1-Sol with the oracle-review skill),
and Google (Gemini 4 Carbon with the oracle-review skill). A simplifier pass
also ran before the workflow dropped it. The ledger has 66 items.

Findings that only one family made:

- OpenAI: the switch publication logs kept only row ids, so a row with the
  right id and a stale value passed.
- Anthropic (Fable): key order could not be told from arrival order; the
  main constructed history discarded its generated input; no valid pool was
  ever beside another option, which the guide's rule depends on.
- Google: `{ pool: undefined }` was never mounted; a final `[undefined]`
  publication was repaired to `[]`; write states were credited to unpooled
  bindings.
- Anthropic (code review): a forged look-alike pool, later raised by Fable
  as well.

All three oracle reviews found that the keyed-state observation dropped its
keys and that the removed scenarios' publication log at mount was no longer
judged. Every enforcement gap is fixed in the oracle; the four law questions
went to the maintainer (decisions 1 to 4). Dispositions: fixed-now for every
enforcement and documentation finding; accepted-design for one property per
law (CR8), which `oracles-design` requires so a failure names its law;
refuted as a cleanup for sharing the `hookDrivers` list between the manifest
and the routes oracle, whose table must not come from the manifest it
judges; stale for the two hand mutants of #2232 that were not rebuilt (a
pooled view that serves the previous view's rows until a later task, and a
Vue first change set that resends them), whose observation the group-switch
law and its calibrations judge.

The reviewers' value, in short: the three oracle reviews agreed on the
observation losses and each added distinct grammar or observation gaps; the
code review found the one production defect. Reviewers that could not run
the suites marked their execution claims; every behavioral claim above was
checked by a run.

Two RED runs also corrected the model. A pooled config beside `gcTime:
undefined` shares, because production pools when the only keys are `query`
and `gcTime`; the model had read "an explicitly supplied undefined field" as
covering `gcTime`. And a `gcTime` of 5 ms beside an unpooled reactive binding
left its replaced Collection subscribed at the next checkpoint, which the
binding retention law allows; the oracle now passes the adapters' 1 ms
default, since only the key matters to the sharing rule.

### CodeRabbit review of `7563d855e`

CodeRabbit left eight findings, and each one held:

- the log records no status, so the oracle cannot show that an absent turn
  happens only while loading (now a stated limit);
- the core gap result lacked its provisional label;
- three writes could share one turn;
- rows were compared as `id:team:age` strings, so another type or an extra
  field passed (rows are now canonical JSON of their selected fields);
- a non-array publication was skipped as absent (it now fails);
- one throwing `unmount()` skipped the other bindings;
- the boundary driver skipped source cleanup when `unmount()` threw (both now
  release independently, and a teardown failure is its own observation);
- Angular's driver dropped an explicit `gcTime: undefined`.

The last one had a neighbor in every driver: each chose the callback form
unless `pool` or `gcTime` had a value, so a reactive binding with
`pool: undefined` or `gcTime: undefined` alone never passed its config. The
drivers now take the config form whenever options are given. Four new
calibrations cover the new checks.

## ORC requirement disposition

| Requirement | Disposition |
| --- | --- |
| ORC-001 contract authority and limits | Met. Each law has a statement, an authority and limits, in the law block and each `oracleProperty`. |
| ORC-002 independent judgment | Met. The models read only the history and import no production helper. |
| ORC-003 distinguishable responsibilities | Met. Grammar, model, driver, checks, calibrations and registration are separate sections with their prose. |
| ORC-004 grammar controls | Met. The removed scenarios' shapes are a fixed history and the boundary's boolean cases fixed histories; the bounds and options are in the limits. |
| ORC-005 production path and observation | Met. Each framework's real hook runs through its driver; core's oracle calls the readers every hook calls. The driver records `data` and `state` as the binding gave them. |
| ORC-006 checker calibration | Met. Every check branch has a corrupted-trace calibration, including a production throw before and after the owed checkpoints. |
| ORC-007 fixed and random campaigns, replay | Met. Fixed-seed and random campaigns run; the replay manifest names every new property. |
| ORC-008 stateful-model minimality | Met. The model keeps the rows and each binding's current equality values. |
| ORC-009 vocabulary mapping | Met. The oracle uses equality fields, equality partition and partition group, and declares the model-only group of an unpooled binding. |
| ORC-010 failure fidelity and cleanup | Met. The driver records a production throw as an observation and releases every binding and source in `finally`. |
| ORC-011 second formulation | Met in part: core's pool config oracle judges the value and sharing rules a second time, without an adapter. |
| ORC-012 review evidence | This record. |
| ORC-013 distinguishing witness for a boundary law | Met. `gcTime` and `gcTime: undefined` share while `autoIndex: undefined` does not; `pooledLiveQueries` passes while its spread copy rejects. |
| ORC-014 controlled-premise handoff | Not applicable. The source is a real local Collection. |
| ORC-015 declared reach | Met. Eighteen declared states, four constructed builders, each built in front of the generated history. |
| ORC-016 law-only oracle files | Met. The oracle files register only `oracleProperty`, and the fixed histories carry no expected answers. |

## Limits

- One source; equality filters only, without another clause or a select; a
  parameter change keeps its binding's equality fields.
- The `gcTime` beside a pool is 1 ms; when a replaced Collection retires
  belongs to the binding retention oracle.
- Partition release timing and view materialization stay with the pooled
  live query oracle; disabled pooled queries, DbClient and Suspense with
  their owners.
- RED, the mutants and the gap reports ran on an earlier `@tanstack/oracles`
  build; only GREEN ran on 0.0.6, in CI.
- CI on `8c598e063` failed one random-seed campaign outside this slice:
  `query-db.refetch-ordered-prefix` in `query-db-collection` (seed
  -944198835, path 5:1:1:6:8:2:13:14:15:20:20: "owed {"id":5,…}, got
  undefined"). CI on `f4f56716c` failed `electric.process-grammar` in
  `electric-db-collection` (seed 744935223, path
  12:3:1:6:10:10:13:17:17:17). Neither package reads a pool.

## Gap reports

- Adapters (seed 2541, the branch before the review fixes, against the
  reports before this slice): no kill lost. Solid 98 to 99, Svelte 105 to
  105, React 102 to 102 (provisional), Vue 66 to 68, Angular 24 to 25,
  Preact 41 to 44 (provisional).
- Core (`src/live-query-options.ts`, `src/query/pooled-live-query.ts`, seed
  2541, provisional: six oracle files fail their baseline locally with
  "Digest already called"): every `configPool` mutant and the dropped
  `createPooledLiveQuery` are killed; dropping `getPooledQueryIdentity`
  crashes production. The other 537 gaps are in functions this slice does
  not change.
