# Path proxy, base-pipeline cache and mangle-check reductions

Version 1, 2026-12-08. Published branch base: `d6b289505ba21eaca482ca71a2e35085e51d4c22`. Measurement merge-base: `eac952d18b4f6954c272a0544d9cc3c845ffdaa7`. The composition is local and has not been published.

These internal refactors keep the adopted ref-proxy, live-query compilation and restart contracts. They add no law, oracle, input restriction, history change, observation rule or run-budget change.

## Changes

- `packages/db/src/query/builder/ref-proxy.ts` (`777fa9d6…`): one `createPathRefFactory(mode, bindings)` supplies bound, unbound and selected path proxies. Each trap keeps its old check order per mode. Bound paths keep per-parent child maps and spread sentinels. Unbound and selected factories keep their own JSON-keyed path caches.
- `packages/db/src/query/live/collection-config-builder.ts` (`b22f44f9…`): seven private base-pipeline cache fields become one array that is never replaced. Cleanup empties it with `length = 0`. `sourceWhereClausesCache` is a getter. `extendPipelineWithChangeProcessing` names the slots by destructuring.
- `packages/db/tests/query/scheduler.test.ts`: the fixture reads the compiled graph, inputs and pipeline through `maybeCompileBasePipeline` instead of private fields.
- `scripts/mangle-private-members.mjs`: the binding-element rule checks only object binding patterns. An array binding names a local, never a property, so the old rule falsely reported tuple-destructured locals as unresolved property uses. Every property position is still checked.
- `packages/db/mangle-cache.json` (`914085eb…`): regenerated with `--write`. It drops 11 names that are no longer private members. It adds 14 names: the new `basePipeline` field and names that only the false positive had blocked.

## Evidence

- **Law:** existing owner contracts; no contract delta.
- **Reach:** existing owners run unchanged. No new reach is claimed.
- **Before/after:** on a separate Linux host, an isolated copy of the final source passed the full `packages/db` suite (58,185 passed, 0 failed, 0 pending), the full `packages/db-ivm` suite (6,285 passed), `test:dist` (1,194), `test:minified-db`, `test:production-errors`, `test:ssr-bundle` and `check:mangle`. `db-ivm` types pass. `packages/db` `tsc` reports only the 11 TS6059 `rootDir` notices for test files that import another package, unrelated to this change. Root `pnpm lint:changed` passes.
- **Review:** an independent review found that the first version's null-prototype array is not iterable, and the adapted fixture failed on it (8 cases). The null prototype guarded only against a patched `Array.prototype`, which is out of scope, so it was removed. The reviewer also asked for named slot reads; the reader now destructures. No other defect was found in the proxy merge, the cache carrier or the checker rule.
- **Mutants:** none for these refactors. See [Changed-function gap checks](#changed-function-gap-checks) for the final composition.
- **Limits:** the runtime benchmark below ran on a source that differs from the final source in three files.

## Official size (`pnpm size:compare --packages db-ivm,db --files`)

With the branch's TopK implementation and the nine core reductions:

| Composition | Package gzip / Brotli | Whole app (eager + lazy) gzip / Brotli |
| --- | ---: | ---: |
| Both cuts (first version), cache with only the stale names removed | −230 / −133 | −207 / +17 |
| Both cuts (first version), regenerated cache | −385 / −288 | −294 / −84 |
| Both cuts (final), regenerated cache, `requestWindow` as on `main` | −410 / −315 | −323 / −76 |
| Both cuts, regenerated cache, rejected-move fix kept | −408 / −257 | −319 / −122 |
| The above with `scheduler.ts` and `wrapper-identity.ts` as on `main` | −421 / −299 | −299 / −32 |
| Final source: the above with the forward-only `difference` | −416 / −301 | −296 / −38 |

Earlier scratch measurements used a mangle cache that still listed `isParentRouted` and `isUnionFrom`, which `check:mangle` rejects. Those scratch figures were up to about 40 Brotli bytes too favorable.

## Runtime benchmark

The 84-configuration incremental-update benchmark (`scripts/bench/compare-incremental-update.ts`, production bundles) compared the branch with `eac952d18` in both run orders, with three fresh fixture repetitions per configuration. Every report has all 84 configurations with 3 repetitions.

| Order | Write time (geomean) | Cold hydrate (geomean) | CI regression gate |
| --- | ---: | ---: | --- |
| `main` first | 0.97× | 0.89× | PASS |
| branch first | 0.95× | 0.87× | PASS |

The 10,000-row unindexed cold hydrate is 0.56× to 0.62× of `main`. Write times have no significant change.

The benchmarked source differs from the final source in three files: `scheduler.ts` and `wrapper-identity.ts`, which are now as on `main`, and `topKState.ts#difference`, which became forward-only. The benchmark calls no `setWindow`, so its windows do not move and `difference` does not run.

## Reductions restored to `main`

The final ownership trace found two changed functions whose oracle owners could not see every wrong implementation:
- `src/scheduler.ts#getActivePublicationContext`, changed by an earlier fold of the publication state into one record;
- the `wrapper-identity.ts` registration functions.

Both files are restored to their form on `main`. The gaps exist on `main` and are recorded in `docs/contributing/oracle-coverage.md`, with a public self-join trace for the publication context. With both restored, the whole app is −299 gzip / −32 Brotli and the packages −421 / −299. Keeping only the scheduler fold measured −322 / −102 for the whole app, and keeping only the wrapper tuple −300 / −72. Either would need its oracle extension first.

## A rejected window move changes no window state

This branch also carries an inherited fix in `requestWindow`. A `setWindow` call made while a failed truncate replay still withholds publication, with no source recovery pending, now rejects before it advances the window-operation generation. It used to advance the generation first. A failed deferred window move then skipped resetting the requested window to the settled window, so the next partial move inherited the abandoned bound.

- **Law:** the limit-admission owner's adopted law (`packages/db/tests/query/limit-admission-oracle.ts`, on `main`): a failed deferred null reset leaves the settled bounds for partial moves after a later successful source replay. Partial options inherit from the last settled window when no move is active (`ARCHITECTURE.md`, partial window options). The law is reused. It also agrees with the law adopted for [#2529](https://github.com/TanStack/db/issues/2529): a window move settles only on a publication that includes its window.
- **Reach:** the owner adds a `health:change` callback that calls `setWindow` while the replay fails (`replayFailureReentry`). It declares `replay failure health callback requested window`, `replay failure callback rejects window` and `reentrant replay failure retains settled next use`. In the GREEN run, the constructed history `health callback move during failed replay` entered all three in 5 of 5 histories, for both the limit and the offset properties and both seeds. The generated campaigns entered them in 4 of 20 (fixed seed 2291) and in 2 and 3 of 20 (random seeds) for limit and offset.
- **RED:** with `requestWindow` in its form on `main`, the full `packages/db` suite fails 13 cases, all in `pagination-oracle.property.test.ts`, under `pagination.limit-admission-replay-pending-valid` and `pagination.offset-admission-replay-pending-valid`, for seed 2291 and random seeds. For example: `TANSTACK_DB_ORACLE_SEED=2291 TANSTACK_DB_ORACLE_PROPERTY='pagination.limit-admission-replay-pending-valid'`, counterexample `{"ranks":[0,…],"limit":1,"offset":0,"negative":-1,"replayRecovery":"source-replay","replayFailureReentry":true}`.
- **GREEN:** with the fix, the full `packages/db` suite passes (58,185 passed, 0 failed).
- **Mutant:** `requestWindow` as on `main`, which advances the generation before the rejection. The owner rejects it, as in RED.
- **Limits:** the extended owner judges partial-option inheritance after the rejected move, and the rejected move's settlement. It does not judge a window move that fulfills while a failed joined replay still withholds its window, the error identity of rejected moves, or recovery after a successful replay. Those are open in [#2529](https://github.com/TanStack/db/issues/2529).

## Changed-function gap checks

All runs use `pnpm gap-report` with seed `409033`, one context, the forks pool and diff base `eac952d18`, on a separate Linux host.

- **`db-ivm`, all changed sources:** the run judged 125 of 466 mutants and was then stopped. The oracles killed 122. The other 3 were timeouts, all in `src/operators/topKState.ts#difference` (`M33` `if-true`, `M35` `&&`→`||`, `M37` `<`→`<=`). Each one let the skip loop assign `skipEnd - 1` to a rank that was already past the excluded interval, so the loop never ended. A timeout is not a kill.
- **Repair:** `difference` now moves the rank only forward. One loop publishes the ranks before the excluded interval and one publishes the ranks after it. A wrong bound now gives wrong output, which the support-window oracle can see, and no single-decision edit can move the rank back. The function keeps the same clamps, sign order and work proportional to the crossed ranks. This is a refactor under the existing TopK laws. No model, history or checkpoint changes. A gap check of `src/operators/topKState.ts` alone on the final source judged 37 mutants, and the oracles killed all 37, including all 7 in `difference`. The run took 1,603 seconds.
- **`db`, all changed sources:** the first run ran out of memory in the baseline after about two hours, at the default heap. A restart with a larger heap was stopped before the baseline finished, to release this pull request. No mutation result is claimed for the changed `packages/db` functions.
- **`supabase-db-collection`:** the controlled run kills 13 of 13 mutants in `serializeQueryIR`. The real-server run kills 4 and crashes 9. In that run, three ordinary e2e files fail on the unchanged baseline with `FixtureParseError`, from the gap tool's test wrapping. The other 114 gaps are in serializer functions that this branch does not change.
- **Limits:** the 341 `db-ivm` mutants that the stopped run did not judge, apart from those in `topKState.ts`, and all changed `packages/db` functions remain without mutation evidence for this composition.
