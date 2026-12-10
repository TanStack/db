# Svelte raw live-query results

Reviewed source and oracle commit: `30a70d412ef4ce0525a22a3473eb79062b892a22`.
PR #2514 started at `0144475cf9f510f5e150199d804334cd36a2248a`.
Current main (`191f411cd`) was merged normally before the oracle replacement.
This record is a self-review; no independent reviewer agent was used.

## Law and repair location

Issue [#2490](https://github.com/TanStack/db/issues/2490) asks Svelte to expose
raw rows without per-field reactive wrapping. The `useLiveQuery` data/state
API supplies the neighboring promises: current ordered rows, keyed state and
reactive consumers agree after source writes. For plain cloneable input,
removing framework wrapping also preserves cloneability and row identity
between those public views. The law does not ban caller-supplied proxies.

The Frameworks coverage owner is the destination. Its shared
`row-snapshot-oracle.ts` deliberately allows framework wrappers while protecting
borrowed source values. It was correctly green under that narrower contract.
`raw-result-oracle.svelte.test.ts` adds the distinct Svelte identity/rawness
judgment; no shared expectation or allowed framework representation was changed.
The PR's blanket proxy rejection in the shared driver was removed, along with
both newly added unit tests. Their source-write and reactive-consumer witnesses
now use the same model and comparison as generated histories.

The repair is still `$state.raw` for `internalData`. Observer notifications
already replace the whole array. No new production state, branch, helper or
recovery machinery is needed. There are no new dependency overrides.

## Evidence block

- **Law:** Plain Svelte results stay raw and cloneable, share row identity with
  keyed state and update derived/effect consumers. Authority and limits above.
- **Reach:** Eight separately registered properties cross list/findOne with
  callback, config, supplied live-query Collection and DbClient config inputs.
  For every path, each ordinary fixed-seed and random campaign reaches all eight
  declared cuts in 8/8 histories: initial, insert, update, delete, empty,
  reinsert, replacement after reinsertion and empty again. Each constructed
  campaign reaches them in 5/5 histories. Reach is reported by `oracleProperty`
  and fails closed. The fixed nested-row history uses the same judgment.
- **RED:** With the original deep `$state` declaration restored, the oracle
  reports raw-result assertion failures on all eight paths. The pre-calibration-
  expansion run had 48 failed and 40 passed tests. An empty list already fails
  at the initial cut; an empty findOne fails once insertion supplies a row.
  This is a retrospective RED for the inherited one-line fix, not a claim that
  this session wrote the original production repair after authoring the oracle.
- **GREEN:** `pnpm --filter @tanstack/svelte-db exec vitest run
  tests/raw-result-oracle.svelte.test.ts --maxWorkers=2`: 120 passed, including
  separate calibration of rawness, identity, derived, effect and clone channels.
- **Mutants:** Restoring deep state fails `raw results`; replacing assignment
  with in-place `splice` fails `derived rows`; copying rows in the data getter
  fails `row identity`. Each reached the public comparison on all eight paths;
  each pre-calibration-expansion run had 48 failed and 40 passed. These are
  assertion failures, not setup failures or timeouts. All mutations were removed.
- **Limits:** Plain nested records and string arrays; 0–3 initial rows, writes
  on keys 0–3, one fresh key 9, scalar payloads -20–20, and up to six arbitrary
  writes before the required lifecycle. Enabled single-source queries ordered
  by ID, in Svelte-compiled effect roots under jsdom at flushSync cuts. No new
  claim about SSR/hydration, arbitrary graphs, caller proxies, optimistic
  settlement, browser scheduling or the reported performance ratio.

Reproduction commands run from the repository root. For original-behavior RED,
change only `internalData`'s declaration from `$state.raw` to `$state`; restore
it afterward. The source then matches main's implementation apart from a comment.
A captured direct replay is:

```sh
TANSTACK_DB_ORACLE_PROPERTY=svelte.raw-result.list.callback \
TANSTACK_DB_ORACLE_SEED=2490 TANSTACK_DB_ORACLE_PATH=0:0:0:0:0 \
TANSTACK_DB_ORACLE_UNIT='random seed: generated' \
pnpm --filter @tanstack/svelte-db exec vitest run tests/raw-result-oracle.svelte.test.ts --maxWorkers=2
```

## Oracle rubric self-review

| Requirement | Result |
| --- | --- |
| ORC-001 | Issue #2490, public result API, bounds and exclusions stated beside the executable law. |
| ORC-002 | Authored rows and writes determine selected values. No observer or production classifier computes expected rows. State participates only in the public identity relation. |
| ORC-003 | File explains law, legal history grammar, independent recomputation, receiving paths and comparisons beside their code. |
| ORC-004 | Grammar reconstructs nested-row insertion/replacement/deletion; mode, input, initial cardinality and write payloads vary. Mandatory drain/reinsert makes absence and next use observable. Removing a consumer channel loses its calibrated law. Invalid absent-key updates/deletes are never emitted. |
| ORC-005 | Real public hook in Svelte effect roots. All modeled cuts compare direct rows, reactive consumers, cloning, rawness and identity. No missing-input hypothesis: authored synchronous sync writes are committed before flushSync. |
| ORC-006 | Original deep state and two neighboring wrong designs rejected at the named comparisons; five independent wrong-observation controls also pass. |
| ORC-007 | Same grammar/check/budget under seed 2490 and fresh random seeds. Framework accepts property, seed, path and unit replay. No fc.commands replayPath applies. |
| ORC-008 | Stateless recomputation from authored rows/writes; no new reference lifecycle state machine. |
| ORC-009 | Map represents source rows; checkpoint names describe public cuts. No production concept is renamed. |
| ORC-010 | ScenarioLifetime disposes the effect root and client, then cleans up the source and dependents, preserving primary and cleanup failures. |
| ORC-011 | No concrete shared production/model semantic-fault hypothesis identified. Selected values come from authored writes, rawness from Node proxy inspection, identity from reference equality, cloneability from structuredClone, consumers from Svelte. |
| ORC-012 | This revision-bound record states the finite repair claim and its omissions; random success is not a universal proof. |
| ORC-013 | Empty/nonempty transitions, same-key replacement and reinserted-row replacement distinguish wrapper removal from stale/no-signal alternatives. |
| ORC-014 | The actual Svelte compiler and scheduler supply the host behavior at the claimed effect-root cut. The controlled source only supplies ordinary committed Collection writes. No real-provider or browser-paint claim is made. |
| ORC-015 | Each path has separately enforced and printed reach for all eight declared cuts. |
| ORC-016 | Fixed history and generated campaigns share model, driver and comparison; no ordinary unit or concrete type tests were added. |

## Production weight

`pnpm size:compare --packages svelte-db --no-scenarios` cannot measure this
package: the tool invokes `vite build --minify`, while Svelte uses
`svelte-package`; Vite fails with `Cannot resolve entry module index.html`.
This is a tooling limitation, not a passing size check.

A direct module comparison strips TypeScript with esbuild, compiles the same
`useLiveQuery.svelte.js` filename with Svelte `compileModule` (`generate: client`,
`dev: false`), then minifies with esbuild (`format: esm`, production NODE_ENV).
Main versus repaired module: 3418 versus 3406 minified bytes, 1697 versus 1688
gzip bytes, 1528 versus 1517 brotli bytes. Svelte and DB imports stay external;
this is a changed-module measurement, not a full application bundle. Production
shrinks without an additional refactor. Test and coverage documentation growth
is separate from shipped code.

## Final verification of the reviewed commit

After the calibration expansion and the `rowsOf` helper extraction, the exact
reviewed source/oracle commit was challenged again. Each of the three production
mutants above fails all eight `fixed seed 2490: generated` path comparisons
(8 failed, 112 deliberately unselected). The direct replay above executes one
comparison and reproduces the original `raw results` failure at `initial`
(1 failed, 119 unselected). Restoring production yields 120/120 oracle checks
passing again. Source and oracle files are clean after removing the mutants.

Local surrounding validation:

- Full Svelte suite: `pnpm --filter @tanstack/svelte-db exec vitest run
  --maxWorkers=2` — 17 files, 1093 tests passed, no type errors. Includes SSR
  fixtures, hydration, conformance, infinite-query and existing hook tests.
- `pnpm --filter @tanstack/svelte-db test:types` — zero errors and warnings.
- `pnpm --filter @tanstack/svelte-db build` and `test:build` — passed.
- Prettier, ESLint and `pnpm lint:changed` — passed, including the commit hooks.

The initial full-suite run preceded only the `rowsOf` extraction (the same
array/single/absent operation moved to a shared helper) and a production comment
edit. The final oracle and Svelte type check ran after both. No surrounding
runtime behavior changed afterward. Main's history and oracle run budgets were
not rewritten or reduced.

GitHub's existing CodeRabbit summary covered `0144475`, with zero actionable
findings; review and inline-comment APIs contained no submitted review items.
There is therefore no external-finding ledger to reconcile or reviewer-quality
judgment to infer. This self-review found the blanket caller-proxy restriction
and missing generated reactive/identity observations described above, and fixed
both. No known reachable violation remains inside the stated raw-result domain.
This does not establish whole-PR readiness until the final pushed head's CI
finishes. Approval holds on the fork's workflows were explicitly released.

## Follow-up correction to this revision's coverage claims

The independent multi-model review found that this revision's `callback` input
actually exercised a zero-argument getter. It also found rawness was observed
outside tracking, result shape was normalized away, and map identity did not
reject stale extra keys. Do not cite this revision's GREEN as covering those
four distinctions. They are repaired and independently challenged in
[the follow-up record](2026-12-08-svelte-review-follow-up.md), which preserves
this revision's evidence and its historical process limits.

## Superseding contract correction

The maintainer clarified that this PR must not introduce new laws. The rawness,
identity and structured-clone requirements described above were unapproved
structural expectations. They have been removed. This record preserves the
experiments at its stated revisions; it does not define the current contract.
See [the correction](2026-12-08-svelte-contract-correction.md) for current
semantic coverage, allowed implementation controls and completed Opus intake.
