# Multi-model follow-up: Svelte raw results

Independent-review target: `3f8ac8a698bb3c5dee09be63156d7b66d930a315`.
Repaired oracle and benchmark commit:
`e9cff3b9b048896f3a0a7c5f3efabb922b146cf7`.
Production remains the inherited one-line `$state.raw` change. This follow-up
changes the test instrument, its registry/coverage, and benchmark evidence.

## Law, experiments and inference

The existing law is that plain query results remain raw when traversed inside
Svelte derivations/effects (#2490), while reactive results, public list/findOne
shape and keyed state retain the public result contract. The independent
source-row model still recomputes expected values from authored writes. No model
rule or expected product behavior changed to match production.

GPT-6.2 Astra demonstrated four false greens with actual Svelte/Vitest execution
in an isolated copy. The original oracle passed all 120 checks for each mutant:
tracking-only proxies, a rejected direct builder-callback route, array-shaped
findOne results and stale map entries after deletion. These are flaws in the
instrument's claimed coverage, not new production defects. GPT-6.1 Sol confirmed
the original green/reach but did not discover the tracking-context distinction.
Claude Opus's independent experiments were still pending when this record was
written; they are not counted as a completed review here. Kimi failed to execute
its brief and was replaced by Sol; that attempt contributes no review evidence.

The repair captures shape, rawness, cloning and selected values **inside each
consumer**, then compares their retained row references to state outside
tracking. Reading state inside a data consumer would introduce another signal
and could conceal a missing data notification, so the driver avoids that.
Exact state keys are compared without coercing their types. Public shape is
compared before list/single normalization.

The old `callback` registration used `() => new Query().from(...)`, which Svelte
accepts as a getter. It did not exercise the documented `q => q.from(...)`
callback receiving path. That getter remains as its own fifth input. The actual
builder callback now consumes Svelte's builder and records invocation only after
that succeeds. The preliminary zero-argument getter probe therefore cannot
satisfy its declared reach. There are now ten paths, not eight.

## Lossless finding ledger

| ID | Original claim and proposed repair | Evaluation and action | Durable destination |
| --- | --- | --- | --- |
| A-001 | Reactive consumers retain only copied values; tracking-only proxy mutant survives. Capture rawness in the reactive consumers before normalization, with clone/identity there if claimed. | **fixed-now**. All consumer channels capture rawness, shape, cloning and original references at their own reads. The tracking-only mutant fails every path. | `capture`, `driver`, `check`; channel calibrations. |
| A-002 | A zero-argument getter is mislabeled callback; rejecting callback fallback survives. Use a builder-consuming callback. | **fixed-now**. Added genuine callback without losing getter histories; invocation has separately enforced reach. | Ten property registrations and registry IDs. |
| A-003 | `rowsOf` normalizes array/row/absence; array-shaped findOne survives. Shared shape oracle excludes supplied Collection and DbClient. Check authored shape before normalization. | **fixed-now**. Every channel checks array versus row versus absence from mode/cardinality on every path. | Channel shape observations/checks/calibrations. |
| A-004 | Identity visits only surviving data rows; stale keyed entries survive deletion. Add exact map membership. | **fixed-now**. Exact uncoerced state keys plus row identity protect both directions of data/state agreement. No reactive state read was added. | `stateKeys`, keyed-membership comparison/calibration. |
| A-005 | Original-behavior RED is retrospective and cannot establish the original pre-edit gate. | **confirmed-open historical evidence limitation**. Retained disclosure; no history rewriting or claim to repair chronology. Forward experiments cannot manufacture original pre-edit evidence. | Original record and this record. |
| S-001 | Same original test-first evidence limitation. | **duplicate** of A-005, with the independent observation retained. | This ledger. |
| S-002 | No new raw-law gap supported; 120 tests and declared reach pass. | The broad no-gap inference is **refuted** by A-001's same-head executed mutant. The GREEN and reach measurements themselves are valid and useful. | Original green baseline and the strengthened tests. |
| S-003 | Shape is normalized away but belongs to the shared shape owner. | **duplicate** of A-003's observation; its coverage inference is incomplete for supplied Collection/DbClient. | Per-path shape observations here. |

Loss accounting for the completed reviews: eight items = four fixed-now, one
historical evidence limitation, one refuted inference and two duplicates. There
is no deferred code repair or unresolved product-policy choice. The original
process evidence remains an explicit limitation, not a claim that production
still violates the raw-result contract. The Opus review remains outstanding.

Astra supplied high-signal, independently executed counterexamples and useful
controls; I would use that reviewer again for adversarial oracle audits. Sol
provided useful execution/independence checks, but its neighboring-owner
assumption missed a receiving boundary. It is useful as a complementary reviewer,
not sufficient as the sole oracle-closure gate. Neither completed review found
a defect in the production `$state.raw` repair.

## Evidence block

- **Law:** Rawness in each claimed reactive context, fresh selected values,
  cloneability, correct list/single shape and exact keyed membership/identity.
  Authority: #2490 and the public data/state/result types, not the mutants.
- **Reach:** All ten receiving properties reach all eight lifecycle cuts in
  8/8 ordinary fixed and random histories and 5/5 constructed histories.
  The two actual callback properties additionally reach `builder callback
  invoked` in every generated/constructed history. Budgets remain eight.
- **RED:** The old comparison was false-green under A-001 through A-004, as
  demonstrated by the isolated original-head runs. With the repaired oracle,
  original deep state fails all ten fixed-seed generated paths. This remains
  retrospective evidence for the inherited production fix.
- **GREEN:** Repaired oracle: 260 passed. Full Svelte suite: 17 files, 1,233
  tests passed. Svelte check: zero errors/warnings. ESLint, formatting and oracle
  lint pass. Production was unchanged throughout this oracle repair.
- **Mutants:** Exact repaired code was copied to the isolated runner and the
  seven mutations below rerun. Every mutation was removed afterward.
- **Limits:** Same bounded plain nested rows, authored sync writes, enabled
  single-source ordered queries and flushSync effect-root cuts. No SSR/hydration,
  caller-proxy, arbitrary graph, optimistic-settlement or browser-paint closure
  is added. Timing measurements are a separate empirical experiment.

| Mutant | Fixed-seed generated result | Classification / observation |
| --- | --- | --- |
| Restore deep `$state` | 10 failed, 250 unselected | Assertion failure: direct rawness, initial or first nonempty single cut. |
| Mutate raw array with `splice` | 10 failed, 250 unselected | Assertion failure: reactive shape/freshness at insertion. |
| Return copied rows | 10 failed, 250 unselected | Assertion failure: direct row identity. |
| Return deep view only when `$effect.tracking()` | 10 failed, 250 unselected | Assertion failure: derived rawness, initial or first insertion. |
| Return array for every findOne | 5 failed, 5 passed, 250 unselected | Assertion failure: single public shape; list controls pass. |
| Omit `state.delete` | 10 failed, 250 unselected | Assertion failure: keyed membership at deletion/drain. |
| Reject builder-callback fallback | 2 failed, 8 passed, 250 unselected | Public mount rejects valid callbacks. Runtime boundary failure, not a refinement assertion or a setup failure; getter/config/Collection/client controls pass. |

The seeded mutation command is:

```sh
pnpm --filter @tanstack/svelte-db exec vitest run \
  tests/raw-result-oracle.svelte.test.ts --maxWorkers=2 \
  -t 'fixed seed 2490: generated'
```

Astra's original controls are under `/tmp/astra-pr2514.V5YPdT`; the parent repeated
the repaired-code mutations under `/tmp/pr2514-oracle-fix`. These temporary logs
are supporting diagnostics. This record anchors their exact source revisions,
mutations, comparison cuts and outcomes independently of those paths.

The rubric changes concern ORC-004/005 (actual callback and consumer contexts),
ORC-006 (four new rejected survivors and independent channel calibrations),
ORC-012/014 (receiving-boundary attribution) and ORC-015 (callback invocation
reach). Model authority, independent recomputation, ordinary fixed/random
campaign parity, failure cleanup and law-only registration remain unchanged.
The historical ORC/process pre-edit evidence is not retrospectively claimed.

## Performance and PR readiness

The production Chromium benchmark and its bounds are in
[the speed report](2026-12-08-svelte-speed.md). It checks checksum freshness and
consumer execution on every measured update; timing never becomes a CI oracle.
Production shipped code did not grow in this follow-up.

Current readiness is **unproven** pending final-head CI and the outstanding
independent review. On the earlier head, the Preview job failed with the
publishing service's `Check failed (404): There is no workflow defined ...`;
that error is not a source-test failure. No CI-success claim is made here.

## Superseding contract correction

The maintainer clarified that this PR must not introduce new laws. The rawness,
identity and structured-clone requirements described above were unapproved
structural expectations. They have been removed. This record preserves the
experiments at its stated revisions; it does not define the current contract.
See [the correction](2026-12-08-svelte-contract-correction.md) for current
semantic coverage, allowed implementation controls and completed Opus intake.
