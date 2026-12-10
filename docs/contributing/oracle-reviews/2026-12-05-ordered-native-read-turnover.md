# Ordered native read turnover

## Law

A fulfilled current ordered request keeps its successful participant outcome
when an independently owned demand retires during its native boundary read,
replay succeeds, and an ordinary covering prefix applies. The loader's work
transition table rejects no legal move.

Authority: `packages/db/src/query/live/ARCHITECTURE.md`, “Ordered requests,
continuation, and recovery,” demand ownership, replay participants and applied
settlement; and the ordered-loader owner's existing request-authority success
and invariant laws.

## Reach

`ordered-loader.native-read-turnover` uses a real on-demand Subscription and
the real ordered loader. Its two enumerated histories vary the window width
between one and two. Unchanged production enters both declared states once:

```text
native read turnover, width 1: 1
native read turnover, width 2: 1
```

Four same-driver controls omit G's held replay result, G's release, the
ordinary retry, or the original provider Promise. A fifth calibration removes
the successful participant before the existing comparison. All five are
rejected at their intended reach or product comparison.

## RED

The exact M474 variant changes the first guard in
`OrderedSourceLoader.finishOrderedPrefixRepair` from
`this.work.kind !== 'repair'` to `false`. Both primary histories then fail
at `after native replay and current request settle` under
`request authority fulfillment and invariant`. The retained cause is:

```text
Ordered loader work cannot move from idle to idle
```

The focused run reports nine failing units because reach, calibrations and
determinism depend on the same two clean histories. The two primary history
failures are the mutation rejection evidence.

After applying that exact one-line mutation, the rejecting command is:

```sh
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false -t 'ordered-loader.native-read-turnover' tests/query/ordered-source-loader-state-oracle.test.ts --maxWorkers=1
```

It exits 1 with nine failing units. Both primary histories report the existing
fulfillment/invariant law at `after native replay and current request settle`,
with `Ordered loader work cannot move from idle to idle` as the retained cause.

## GREEN

After restoring the production guard:

```text
focused property: 9 passed
complete ordered-loader owner: 1,890 passed
test TypeScript project: passed
targeted ESLint: passed
```

The exact restored-source commands are:

```sh
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false -t 'ordered-loader.native-read-turnover' tests/query/ordered-source-loader-state-oracle.test.ts --maxWorkers=1
env -u TANSTACK_DB_ORACLE_SEED -u TANSTACK_DB_ORACLE_PATH -u TANSTACK_DB_ORACLE_PROPERTY -u TANSTACK_DB_ORACLE_UNIT pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false tests/query/ordered-source-loader-state-oracle.test.ts --maxWorkers=1
pnpm --filter @tanstack/db exec tsc --noEmit -p tsconfig.test.json
pnpm exec eslint packages/db/tests/query/ordered-native-read-turnover-driver.ts packages/db/tests/query/ordered-source-loader-state-model-oracle.ts packages/db/tests/query/ordered-source-loader-state-oracle.test.ts packages/db/tests/oracle-config.ts
```

The production file's SHA-256 returned to
`dc13deefd23aba0376419e05b2db1cf62d8b97ae21051490f9969dd770cabce1`.

## Mutant

M474 is the `if-false` variant at the
`finishOrderedPrefixRepair` entry guard. The new histories reject it through
the existing fulfillment and invariant comparison; no new product law or
production repair is required.

## Limits

The receiving path uses an exhausted empty source, widths one and two, and a
one-shot controlled wrapper around the real native boundary read. It proves
neither public `setWindow` timing, a real provider or index getter causing
the reentry, nonempty window publication, framework scheduling nor
all-caller equivalence.

## Rubric review

- ORC-001: the property names the architecture authority and its component
  boundary limits.
- ORC-002: the model reads native calls, Promise identity, event order and
  participant outcomes. It does not read the loader's work slot, chain
  metadata or acquisition map.
- ORC-003: the existing request-authority law and comparison remain separate
  from the new enumerated history, production driver and receiving admission.
  The model companion explains the test-only “read turnover” abstraction.
- ORC-004 and ORC-007: not applicable. This is a finite enumerated source, not
  a generated history grammar or random campaign.
- ORC-005: both widths enter through the real Subscription and ordered loader.
  The comparison runs after provider settlement and records the participant
  outcome and any thrown invariant error.
- ORC-006: the exact M474 production mutant reaches the intended comparison and
  is rejected there. The five property calibrations separately challenge four
  receiving premises and the product comparison.
- ORC-008: not applicable. The change adds no state to the existing
  request-authority model.
- ORC-009: “read turnover” is declared as a test-only history label that
  combines G's demand retirement, native replay completion and an ordinary
  covering prefix during R's boundary read.
- ORC-010: the production driver copies its causal observations before cleanup.
  `withHistoryCleanup` preserves the driver's work result or error against
  cleanup errors and performs loader, Promise, observer, subscription and
  Collection cleanup. The property then compares the copied observations.
- ORC-011: no plausible shared semantic fault with a meaningfully different
  formulation was identified. The property uses the existing independent
  request-authority comparison.
- ORC-013: widths one and two both reach the premise. Omitting each required
  receiving step is rejected, and removing the successful participant is
  rejected by the product comparison.
- ORC-014: not triggered beyond the declared component boundary. No provider,
  framework or public-window schedule is claimed.
- ORC-015: the enumerated property declares both width states, and each is
  entered once. The framework's reach unit fails if either state is absent.
- ORC-016: the property and its calibrations use one shared model, production
  driver and comparison. No ordinary unit test or separate expected answer was
  added to the oracle file.

An independent oracle review reran the focused property and found no blocking
issue for this bounded claim. It identified one precision issue: a
reference-inequality observation was named as if it established separate
demand ownership. The final driver instead records the directly observed fact
that R's repair request is unfiltered. G's distinct public snapshot request and
retained release callback establish separate logical ownership.

The reviewed source binding is:

```text
ordered-native-read-turnover-driver.ts             8f3722de6b416a2169a1ad6203ca44782b7d9f3c4e1f9ad4a44c341e099c4b5b
ordered-source-loader-state-model-oracle.ts         6dfbeac421362d1db4ca9abbe01e9d8c860603717ae47a1dac732c7db7eb1676
ordered-source-loader-state-oracle.test.ts          6ff19f4a62fb2898b690706b88ae89bc5cb6db9c4c767c0741e60a4a84773aa5
oracle-config.ts                                    d49c797e080b82638a744ff93232038751071028c2694a938d90f4497f486039
ordered-source-loader.ts                            dc13deefd23aba0376419e05b2db1cf62d8b97ae21051490f9969dd770cabce1
```
