# Truncate-readiness uses its TLA model directly

The two `oracleProperty` registrations in
`packages/db/tests/truncate-readiness-oracle.test.ts` now obtain their
predictions and judgments from `@tanstack/oracles/tla`. The old TypeScript
status predictors, assertion helpers, and recorded-judgment transport were
removed. Production source is unchanged.

## Preserved contract and model alignment

The replacement-intent law and the reentrant-batches law retain their exact
statements, authority, limits, ownership lists, labels, histories and original
three calibrations. Their authority remains the opening contract, the
glossary's terminal loading-error rule, and the Collection sync-lifecycle
documentation cited by the owner.

The design-grammar trigger applies because an established model is being
replaced. Its parts are the receipt protocol (`s`), Collection status,
observation stage, final authored readiness intent, and the replacement or
reentrant family. First intents and explicit/default readiness stay distinct
production inputs. Only the final intent decides readiness at these cuts.
Observation stage is model-only: it aligns existing observations with the
formal actions and does not describe a production queue.

`review-evidence/cache-receipt-tla/TruncateObservations.tla` extends the
existing `ReceiptSettlement.tla`. The receipt protocol supplies immediate
truncate visibility and optimistic settlement. The observation layer states
the existing status, row, key and event promises. Its recovery bracket is
model-only setup; this core driver does not exercise persisted recovery.
The earlier prototype separately reconstructed that bracket using the
original model's `Init` and `StartRecovery` actions.

The 54 replacement histories cross loading/ready/error, an optional held
optimistic transaction, and both authored truncate intents. Nine reentrant
histories cross both intents on an initially loading Collection. These remain
enumerated histories, not a claim of newly generated reach. The original
`initial-error` reach declaration remains recorded from actual production
status; the first semantic observation also checks that fact against TLA.

Every original row, readiness and publication cut remains. Replacement
publications record agreement with the actual committed status, which is
independently checked against TLA. This preserves arbitrary publication
counts. Reentrant observations retain the exact ordered status array. The
commit-return obligation records a failed return before rethrowing, so TLA
rejects that recorded checkpoint and the framework preserves the cause.
Setup and other production exceptions are not blanket-converted to verdicts.

The three prepared graphs are independent of production and selected by the
authored family and held-transaction input. Each preparation is bounded by
five seconds, 100 states and 200 transitions. They retain the original eight
receipt invariants. No adapter API change was required.

## Validation and reproduction

The DB base is `ff10ca7f170f676d0df5440db5b8cf8036912be4`.
The fixed gap-check seed is `20261223`. Both campaigns select only this
oracle file, retaining its full ownership over `sync.ts`, lifecycle
`markReady`, and lifecycle `fail`. A focused config imports the normal DB
Vite configuration and overrides only the include, coverage, and worker count:

```js
import { mergeConfig } from 'vitest/config'
import base from './vite.config.ts'
export default mergeConfig(base, {
  test: {
    include: ['**/truncate-readiness-oracle.test.ts'],
    coverage: { enabled: false },
    maxWorkers: 1,
  },
})
```

Write that config as `packages/db/vitest.tla-migration.config.mjs` and run:

```sh
export pnpm_config_verify_deps_before_run=false npm_config_verify_deps_before_run=false
node node_modules/@tanstack/oracles/oracle-gaps/index.mjs start \
  --env-prefix TANSTACK_DB_ORACLE --package packages/db \
  --source src/collection/sync.ts,src/collection/lifecycle.ts \
  --config vitest.tla-migration.config.mjs --contexts 2 \
  --seed 20261223 --no-store --out /tmp/truncate-tla-gap
```

Wait with `oracle-gaps watch` using the pid and log path printed by `start`.
For the original registration use the base commit's test file and the same
framework package, config, engine, sources and seed. Heavy campaigns run on
remote compute; a single-file `--no-mutants` preflight may run locally.

No production defect was fixed, so there is no production RED/GREEN claim.
The original three calibration drivers continue to inject a failed run that
did not fail, a forbidden later readiness publication, and retained old rows.
Their original law names and bound history remain intact.

## Same-seed mutation evidence

The unchanged-registration run is `dc063fb0e139`; the native-registration run
is `53bc332e615d`. Both pass all 69 tests with no typecheck diagnostics and
judge the same 1,292 stable mutant keys using seed `20261223`, two contexts,
no stored evidence, the same sources and the same framework package.

**All 63 previously killed keys remain killed.** The candidate kills 64;
there are no lost kills. The only changed outcome is
`collection/lifecycle.ts:M12`, which removes the transition table's `loading`
entry. It changes from uncovered with a detected production crash to a kill
under `truncate-readiness.replacement-intent`. A separate local focused replay
of that mutant, run `8fe0c544c9e4`, also passes the 69-test baseline and kills
it. The native checker can retain a recorded commit-return violation even
when cleanup also throws; the previous transport could lose that judgment
when cleanup replaced its marked exception.

The remaining outcome counts are unchanged: 141 survivors, 607 unreached,
and 65 owned production crashes. The report totals **813 open gaps** in both
runs. Uncovered mutant outcomes fall from 416 to 415 solely because of that
additional kill. These are focused-owner results, not repository-wide
coverage claims or gap closures for unrelated contracts.

The [stable-key evidence](../../../review-evidence/native-tla-truncate/registration-comparison.json)
retains every previous killed key and its new classification, both report
hashes, production input hashes, tested payload hashes, baseline/typecheck
results and the additional kill. The raw reports are retained locally under
`/tmp/tla-registration-migration/tla-gap-before` and `tla-gap-after`.
The oracle source received formatting after the remote payload was made;
that is recorded separately from the tested payload hash. Explicit lint and
TypeScript checks pass on the final files.

## The model is validated separately from production

`TruncateValidation.tla` now states the existing law's state and action
properties separately from the transition and ALIAS definitions. The loader
includes them in every preparation. A model that revives a failed sync run,
uses the wrong intent, loses a row, or violates the declared observations
fails before it can supply predictions.

Three complete native graphs pass both tla-ts and independently pinned TLC.
Twelve deliberately wrong TLA variants fail their exact intended property.
These are mutations of the model, distinct from the original corrupted-driver
calibrations and production mutation campaign. A prepared-graph bijection
preserves every state identity relationship, action label, edge multiplicity
and observation when validation is enabled. No allowed behavior is narrowed.

A broader independent pass also checks the original receipt, readiness,
retirement and deletion configurations without the oracle-history prefix
restriction: 45 original configurations produce their expected outcome in
both engines, including retirement's fairness-based progress check and its
no-fairness counterexample. Together with the native observation checks,
that is 15 positive searches and 45 named counterexample controls. All
positive distinct-state counts agree. The [model-validation receipt](../../../review-evidence/native-tla-truncate/model-validation.json)
retains exact inputs, checker pins, counts, counterexamples and limitations.

TLC 1.7.4 rejects the native configuration's `ALIAS` keyword. The original
protocol checks use pinned TLC 1.7.4; the native observation checks use pinned
revision `7c00e6c`. The failed compatibility attempts are retained in the
receipt. Action-safety counterexamples can have different category labels
in the two engines, but they reject the same named property.

After model validation was enabled, full gap run `8f6ac829091a` again passes
69 tests, retains all 63 original kills and the additional kill, and reports
the same 813 gaps over the same 1,292 keys. The [final stable-key comparison](../../../review-evidence/native-tla-truncate/validated-registration-comparison.json)
records the model-validation payload actually used in that campaign.

The formal checks are exhaustive within each configuration's finite bounds.
They add no fairness to the receipt or truncate models, establish no
unbounded result, and do not prove production progress. The broader runnable
validation stage remains a prototype rather than a configured CI job; the
actual truncate preparation enforces its model properties on every run.

## Dependency and scope limits

This remains a cross-repository prototype. The installed framework is a
physical package built from the unreleased native-TLA working tree, rather
than a source symlink that would pull in a different Vitest major. Both runs
use DB's Vitest 5. The overlay also supplies `tla@0.0.24` and its exact
compiler dependencies. Package manifests and the lockfile retain their
committed values; no local `file:` pin is proposed for CI.

Landing requires a released framework version with the `/tla` export, a DB
dependency upgrade to it, and an explicit `tla@0.0.24` development dependency.
The original tested base pins `@tanstack/oracles@0.0.9`; the public prototype
branch inherits `0.0.11` after the subsequent setup upgrade. Neither release
provides the native entry, so this registration still requires the prototype
overlay. The matching adapter is available at
[oracles commit c10244dc](https://github.com/TanStack/oracles/commit/c10244dc017befea4dd00e1a5597e3f71b71088f).
No npm release has been published for this prototype.

Before publishing the DB branch on 2026-12-25, the single-owner preflight was
repeated on DB base `a42281021`: run `ed0552159d26` passes all 69 tests using
the same local overlay. This `--no-mutants` run verifies the current
registration; the earlier full mutation evidence remains tied to its
recorded base.

The focused campaign does not audit other oracle owners or close their
contracts. It does not exercise persisted recovery, prior accepted writes,
fresh subset demand, receipt rejection, browser/provider receiving paths,
arbitrary interleavings, or unbounded progress. Full-file ownership is
preserved; its baseline gaps remain open rather than being hidden by a
narrower ownership declaration.
