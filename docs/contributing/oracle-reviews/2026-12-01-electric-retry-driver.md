# Electric retry driver: distinct optimistic holds

Reviewed release PR [#2497](https://github.com/TanStack/db/pull/2497), head
`632721783cc7f6022482da6fb9359a388aa845f1`. This record describes a test-only
repair based on `main` at `8b9d36e75218bddddc017a68fec2f6d2ba9313b3`.
Package source and test files are identical between these revisions. The
initial audit below is a self-review; the preparation review follows it.

The failing job was
[Test (collections-4)](https://github.com/TanStack/db/actions/runs/46747401127/job/143005027502).
The independent retry model expected an unmet subset demand and hidden snapshot
row after `demand, hold, release, hold, up-to-date`. The driver instead observed
a fulfilled demand and visible row. It supplied every optimistic transaction
the same persistence promise. The first release resolved that promise, so the
second transaction could not hold the snapshot. The repair belongs in the
production driver, under the adversarial-review repair-location table.

- **Law:** Each optimistic transaction's mutation function has its own
  settlement. Accepted sync transactions wait behind a persisting optimistic
  transaction; applied settlement keeps subset waits pending until visibility.
  Truncates apply immediately. Authority: the glossary's accepted sync
  transaction and applied settlement contracts and the existing retry model's
  adjacent contract prose. No expected result or model rule changes.
- **Reach:** `electric.retry-renewed-hold` constructs all four source modes.
  Its input varies one to three released holds before the current hold. The
  existing driver and comparison check every step, including snapshot delivery,
  final release, and cleanup. Reach additionally requires the actual current
  transaction's public state to be `persisting` at snapshot delivery.
  Final fixed/random reach counts: full-log 13/12, progressive 12/13, eager 13/12,
  changes-only 12/13. Each construction contributes five histories per campaign.
- **RED:** The exact CI replay below fails on the reviewed head: demand
  `fulfilled` instead of `pending`, row visible instead of hidden. Before the
  driver repair, the new full-log construction fails at the same comparison.
- **GREEN:** The repaired driver passes the exact CI replay. Both selected
  Electric oracle files, lifecycle support tests, and type tests pass: 589 tests,
  no type errors.
  Targeted ESLint, `pnpm lint:changed`, formatting, and `git diff --check` pass.
- **Mutant:** Restore the original singleton persistence promise while keeping
  the new campaigns. The full-log construction fails at snapshot delivery with
  the original demand and row mismatch. This is an assertion rejection at the
  intended checkpoint, not a setup failure or timeout.
- **Limits:** The added grammar covers sequential holds at the controlled
  ShapeStream boundary. It does not add provider retry schedules, simultaneous
  holds, real-service behavior, or native persistence hosts. The unchanged
  retry grammar still generates its earlier error/abort/acceptance histories.
  No production behavior or shipped bytes change.

Run from the repository root:

```sh
TANSTACK_DB_ORACLE_SEED=-903876084 \
TANSTACK_DB_ORACLE_PATH=10:1:0:0:1:11:8 \
TANSTACK_DB_ORACLE_PROPERTY=electric.retry-decision \
TANSTACK_DB_ORACLE_UNIT='random seed: generated' \
pnpm --filter @tanstack/electric-db-collection test \
  tests/electric-oracle.property.test.ts \
  --coverage.enabled=false --typecheck.enabled=false --maxWorkers=1 \
  -t '^Electric adapter laws(?: | > )electric\.retry-decision(?: | > )random seed: generated$'

# Supply package-export declarations on a fresh checkout before type checking.
pnpm --filter @tanstack/electric-db-collection... \
  --filter @tanstack/db-sqlite-persistence-core... build

pnpm --filter @tanstack/electric-db-collection test \
  tests/electric-oracle.property.test.ts \
  tests/electric-sdk-delivery-oracle.property.test.ts \
  tests/electric-lifecycle.test.ts \
  --coverage.enabled=false --maxWorkers=1
```

The exact shrunk history remains an input to the existing fixed-history
comparison. The original generator, seed, run budget, and replay coordinates
remain unchanged. The focused property uses a structural input arbitrary so
constructed histories can shrink without rewriting the original generator.

| Rubric | Evidence |
| --- | --- |
| ORC-001–003 | Existing authority, reference model, and comparisons remain. Local prose explains the added histories and observation. |
| ORC-004 | The original CI history is retained. Hold count covers 1–3 prior releases; four source modes distinguish ordinary application, truncate application, and sources without subset waits or rows. Alternating hold/release pairs exclude overlapping holds. |
| ORC-005 | Real Collection and Electric adapter, controlled ShapeStream; public rows, subset settlements, readiness, health, and cleanup remain compared at each step. Transaction state witnesses the fixture's hold. |
| ORC-006 | Restoring the resolved-promise driver produces the original assertion mismatch. Bound missing-state calibrations test each reach obligation. |
| ORC-007 | The fixed campaign keeps seed 42731; both campaigns use 30 histories. The original exact seed/path replay passes after repair. |
| ORC-008–009 | Reference state is unchanged. The driver counts distinct optimistic holds and observes the public transaction state. |
| ORC-010 | Only the current hold needs cleanup; all previous holds have settled. The cleanup warning repair below preserves secondary diagnostics alongside the original comparison failure. The exact CI replay preserves its snapshot comparison. |
| ORC-011 | No shared semantic fault hypothesis requires a second model; the diagnosed defect is a fixture premise. |
| ORC-012 | This revision-bound record states the repaired boundary, original and neighboring witnesses, mutation evidence, and limits. |
| ORC-013 | The same checkpoint distinguishes an unreleased current hold from its subsequent release. Progressive mode retains immediate truncate application. |
| ORC-014 | No new cross-provider claim. The installed-client retry receiver shares the unchanged model; repeated holds remain explicitly controlled-boundary evidence. |
| ORC-015 | Four mode-specific constructions return fresh objects. Every generated history independently requires its reach observation, with a bound removal calibration per mode. |
| ORC-016 | Fixed and generated histories use the same model, driver, and comparison. The ordinary lifecycle support test stays in electric-lifecycle.test.ts. |

The unrelated Preview job failed in `pkg-pr-new` with HTTP 404:
`There is no workflow defined for BJPV0MI24S`. It had already built and checked
the package tarballs. The test repair does not address that service failure.

## Preparation review

An independent correctness review confirmed the per-hold repair and found an
inherited diagnostic gap in its shared runner. A primary assertion failure
followed by a cleanup rejection reached `withElectricCleanup`, but the runner's
no-op `console.warn` spy discarded the secondary error. An in-memory Vite
transform of the exact CI history demonstrated the loss: cleanup emitted
`REVIEW_SECONDARY_THROWN`, while only `REVIEW_PRIMARY_AT_SNAPSHOT` survived in
the report. This was an assertion result, not a setup failure.

The runner now suppresses only the known on-demand preload warning. It forwards
cleanup diagnostics and other warnings. The ordinary lifecycle support test
crosses a primary failure with a cleanup rejection and a later cleanup. It
checks the primary identity, secondary identity, and later resource release.
It fails with the original warning suppression and passes with the repair.
The same in-memory, same-runner injection now reports both
`REVIEW_PRIMARY_AT_SNAPSHOT` and `REVIEW_SECONDARY_CLEANUP`. That injected run
still fails intentionally on the primary assertion; diagnostic preservation is
its successful result. No production model or product expectation changes.

The simplification review proposed binding `recordedAssertionJudgment`
directly. The focused property previously constructed a comparison object and
replaced every member except that function. The final property binds the same
model function directly.

The correctness review also noted an unverified broader question about
property-level failure labels during shrinking. It demonstrated coarsened
labels, but no current-history reduction that changed its observation cut.
The original CI failure and its exact replay both fail at snapshot delivery.
This record does not claim a general audit of failure-label precision. A
two-cut reduction experiment belongs with
`packages/db/tests/oracle-assertion-adapter.ts` and the pinned oracle framework;
the prospective investigation is separate from the confirmed cleanup gap.

## Replay registration follow-up

The first PR head, `53ff1a41e95a4872300c5e9312a6379789d881b3`, omitted the new
property from `oracle-replay-manifest.ts`. CI correctly rejected that head:
`names an owner for every registered property` reported
`electric.retry-renewed-hold` as ownerless. The same focused check reproduced
the failure locally before this follow-up.

The existing manifest contract requires every registered property to name its
actual replay owner. Adding the suffix to the existing Electric owner group
supplies that route and its random-campaign selector. It changes no model,
history, observation, run budget, or production code. The exhaustive manifest
comparison rejects removal of the entry, as the original RED demonstrates.

Guarded replays with seed `42731`, path `0`, and each of
`random seed: generated` and `random seed: renewed optimistic hold:full-log`
pass. Both report the Electric oracle file as owner and a completed one-run
witness with `executions: 1`.

The complete `oracle-replay.test.ts` suite passes all 125 tests after this
registration. Targeted ESLint, oracle lint, formatting, and diff checks pass.
