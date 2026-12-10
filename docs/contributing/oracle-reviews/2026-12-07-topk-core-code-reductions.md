# Core reductions supporting ordered-window optimization

Version 1, 2026-12-07. Published branch base: `d6b289505ba21eaca482ca71a2e35085e51d4c22`. The source hashes below identify the reviewed local composition; it has not been published.

These internal refactors preserve the adopted query, identity, projection, comparison and lazy-target contracts. They add no law, oracle, input restriction, history change, observation rule or run-budget change.

The implementation shares source traversal, reference encoding branches and evaluator setup; replaces the private FROM result record with a tuple; removes a parallel lazy-mode Boolean; combines wrapper identity data; and removes duplicate SELECT handling. The reference-value comparison changes only private classification.

The applicable existing owners include optimizer semantics, IR stable identity, identity/output shape, public-container copy, functional include projection, evaluator semantics and comparison. Their public entry points and checkpoints remain unchanged.

## Evidence

- **Law:** existing owner contracts and authorities; no contract delta.
- **Reach:** the existing campaign constructions run unchanged in the reseeded comparison. No new reach or broader domain is claimed.
- **Before/after:** 1,763 checks in 30 files plus 251 in seven additional files passed before these reductions. All 2,014 checks in the same 37 files passed with the scratch composition and again on the formatted active sources. Fixed comparison seed: `409033`; no registration was lost or added. An additional unseeded active-root run passes all 2,014 checks. A behavior-preserving refactor has no production-defect RED claim.
- **Types/lint:** active `packages/db` typecheck and root `pnpm lint:changed` pass.
- **Review:** independent source review found no actionable issue across all nine source overlays.
- **Mutants:** final changed-function gap checks and stable-key retention remain pending. Prior partial IVM results do not close these core changes.
- **Limits:** these checks do not establish final TopK runtime performance, real-provider behavior, whole-repository correctness or PR readiness. The exact final composition still needs official size, runtime, full applicable checks and mutation evidence.

The reproducible test selection is below. Run it from `packages/db` with `TANSTACK_DB_ORACLE_SEED=409033`, `vitest run`, and the package configuration; paths are package-relative.

```text
tests/query/optimizer.test.ts
tests/query/optimizer-semantics-oracle.test.ts
tests/query/optimizer-semantics.test.ts
tests/query/identity-output-shape-oracle.test.ts
tests/query/identity-output-shape.test.ts
tests/query/includes-alias-shadowing-oracle.test.ts
tests/query/includes-alias-shadowing.test.ts
tests/query/compiler/subquery-caching.test.ts
tests/query/compiler/subqueries.test.ts
tests/query/subquery-user-value-oracle.test.ts
tests/query/subquery.test.ts
tests/query/ir-stable-identity-oracle.test.ts
tests/query/ir-stable-identity.test.ts
tests/query/union-all.test.ts
tests/query/builder/union-all.test.ts
tests/query/cold-join-reconciliation-oracle.test.ts
tests/query/compiler/in-evaluator-oracle.property.test.ts
tests/query/compiler/evaluators.test.ts
tests/query/compiler/evaluators-oracle.test.ts
tests/query/compiler/select.test.ts
tests/query/aggregate-select-oracle.property.test.ts
tests/query/builder/select.test.ts
tests/query/public-container-copy.test.ts
tests/query/expression-helpers.test.ts
tests/query/includes-functional-projection-oracle.test.ts
tests/query/public-container-copy-oracle.test.ts
tests/query/select-spread.test.ts
tests/query/aggregate-select.test.ts
tests/query/includes-functional-projection.test.ts
tests/query/select.test.ts
tests/comparison.test.ts
tests/comparison-calibration.test.ts
tests/comparison-oracle.property.test.ts
tests/integration/uint8array-id-comparison.test.ts
tests/query/compiler/lazy-targets.test.ts
tests/query/builder/ref-proxy.test.ts
tests/query/ordered-comparison.test.ts
```

## Reviewed sources

| Source | Before | Formatted active |
| --- | --- | --- |
| `packages/db/src/query/optimizer.ts` | `c628681461eec89b7833eb54897d331305034f1ff9707e416bdf65fa8aa70489` | `b3106afd5f2400da50337d425e578b1aa6598e8c7568d18cbd3b493c301cb3c0` |
| `packages/db/src/query/ir-stable-identity.ts` | `0dce5e6b9923f38514a88fb118cf3133e06a4f818cf6749b0c1ca968569d083a` | `51b85a16232168540b4aa8b0d109801f0a2adb6038edd8420db90071c69cd9e2` |
| `packages/db/src/query/compiler/index.ts` | `ecb9dddfd9404e5e304f40dde0bb9eec49f7265d18916da81d609cdeadfd9a4d` | `59345d25f139618ea7a02b1d367b255fa78b403fe4491c4a13e36d11c22bbcb2` |
| `packages/db/src/query/builder/wrapper-identity.ts` | `2b1d67413180a2846930e87fac17d66005148cd02297e8e3da8c107802272444` | `bee808fbc609b87225dbffcc481a2a9a0baaadd0c6c4c9acf9bad300790ce51b` |
| `packages/db/src/query/compiler/lazy-targets.ts` | `0cc3415d7b1ebf314ad14a464ff0939fed4b5b204d1d8f02aabd3e432cd82d10` | `acee38f2904cecc7ba412a9dc8f6824e8a049128e097aad74eabefc478b7aae1` |
| `packages/db/src/utils/comparison.ts` | `78c8163a2b6819ffd59f5aedc4b40d0490042c7dc3ca0799e84a2f0f9fb170de` | `f058f48ca2ae73a3f750b398f1b1cc558b14057e837a429dc321396d722521ea` |
| `packages/db/src/query/compiler/evaluators.ts` | `595252550d100d3b621bc44bfdec091429a90471ae46b6b27c0c953edc5c4318` | `65ad357c938a2257d0c65233a86dde2986eb49ecf3bf297a09de7bf949f81a17` |
| `packages/db/src/query/compiler/func-evaluators.ts` | `425b0c5f2028dbc35c37219704b04a859d1d68f30d2b863f48e0ea2381f8f628` | `e8c519592b2223078bb8293e79d8418766b5d438c31637ce760e852ca75ff6db` |
| `packages/db/src/query/compiler/select.ts` | `f203467cf243ad0c959f7ac0a59f1cb97f76cf3d9cdb46f9f649e9ada29a5e1f` | `c27fd398f5830c108a6d8368cb90c04d588c0081eeacd65d3ed06218e863214c` |


Local raw reports and application backups: `/tmp/2501-core-projection-evaluator-validation-1207` and `/tmp/2501-reviewed-core-application-1207`. These paths supplement the commands and source hashes; their existence is not mutation or readiness evidence.

## Update, 2026-12-08

`packages/db/src/query/builder/wrapper-identity.ts` is restored to its form on `main`. Its changed registration functions had no oracle that observes the registered wrapper name, so keeping the reduction would have needed a new admission-error observation first. The other eight reductions remain. The gap and its needed witness are recorded in `docs/contributing/oracle-coverage.md` under "Publication context and wrapper names: open owner gaps (2026-12-08)".
