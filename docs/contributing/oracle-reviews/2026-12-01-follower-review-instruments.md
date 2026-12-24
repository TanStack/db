# Follower review instrument repairs

This append-only record concerns review of HEAD
`6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf` with the formatted v111
oracle-only overlay. HEAD alone does not identify the tested oracle sources;
the source hashes below do. These repairs change test instruments, not shipped
production. All 338 production source hashes still match HEAD. This record
does not close the remaining production defects or establish PR readiness.

## G01: deciding errors and compiled Query reach

The live-query architecture's replay-failure rule requires the deciding Error
object to reach the replay event, `lastSubsetError`, and a waiting window
operation. A different Error with the same message is insufficient. The
October 30 raw Collection decision keeps applied source publication separate
from a compiled query's complete-result publication.

Convex's shared comparison now checks each rejected reason by identity. It
also checks the direct subscription's `lastError`, its error-event cardinality
and identity, and the compiled query's `utils.lastSubsetError`. Ten bound
controls cross synchronous throw and Promise rejection with five observed
channels. The authored Error supplies the independent expected reference.

Both compiled Query properties now enforce every required observation in each
generated history. Their existing semantic judgment runs first, so a missing
marker cannot replace an already observed semantic violation. Seven bound
single-marker omissions per property calibrate this obligation. The raw
applied-transaction model and compiled complete-result model remain separate.

| Evidence | Result |
| --- | --- |
| Before comparison repair, Convex | 18 original registrations pass; eight copied-error controls expose false greens; two direct-last-error controls were already effective. |
| Before comparison repair, Query | 49 original registrations pass; all 14 missing-marker controls expose false greens. |
| Repaired Convex comparison | 28/28 pass, including ten bound identity controls. |
| Repaired Query comparisons | 63/63 selected pass, including 14 bound omission controls; 37 unrelated registrations are not selected. |
| Required reach, both campaigns | Every Convex state reaches five histories per construction and 30 generated histories. Each compiled Query state's counts are five constructed and 60 generated. |
| Supporting validation | Both package typechecks, focused ESLint and named changed-oracle lint pass. |
| Independent follow-up | Original raw-publication reviewer rechecked source, controls, logs and hashes; no remaining G01 comparison blocker within this scope. |

The fixed campaign seed remains 20261030. Existing property IDs, seven states
per family, fixed histories and run budgets 30/60 remain. The mutant evidence
is comparison-level: copied observed errors and omitted observation markers.
It is not a production mutation result.

Reproduce the normal comparisons from the repository root:

```sh
pnpm --config.verifyDepsBeforeRun=false --dir packages/convex-db-collection exec vitest run --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false tests/lazy-paging-load-outcome-oracle.property.test.ts
pnpm --config.verifyDepsBeforeRun=false --dir packages/query-db-collection exec vitest run --config vitest.source-integration.config.ts --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false tests/collection-publication-query-oracle.test.ts -t '^query-db[.]collection-live(?:-and-raw)?-replay(?: | > )'
```

Limits: Convex here uses controlled core subscriptions and compiled queries;
this evidence does not claim a Convex SDK/backend receiving path. Query uses
the real QueryClient and adapter with a controlled provider. The five error
channels are those this production driver actually records. No arbitrary
reentry, universal cleanup, production GREEN, or changed-function gap closure
follows from these instrument controls.

Two sibling omissions remain individually accounted for: G01-S01 is copied
direct waiter/event errors; G01-S02 is copied compiled `lastSubsetError`.
The same shared comparison now rejects both.

## G05 / R12: SQLite-owning descendants outlive wrapper close

ORC-010 requires resource release without losing the original failure. The
accepted Electron receiving requirement also forbids removing the database
directory while its launched process group still owns SQLite. Root-process
`close` and successful signal delivery do not establish group termination.

The new ordinary instrument witnesses cross wrapper/direct launch with
timeout/valid-result settlement. A real SQLite-owning descendant ignores
SIGTERM and does not inherit the wrapper's stdio. Its recorded PID, process
group and open SQLite descriptor establish ownership before the removal
checkpoint. The earlier cooperative-child and delayed-stdout controls remain.

Before the support repair, eight intended assertions failed and five existing
controls passed. All four real cases observed removal while an owner remained
alive; all four controlled cases observed settlement at root close while the
group remained alive. These are resource-removal comparison failures, not
timeout-as-kill claims.

The repaired support waits for root stdio closure and observed absence of the
owned POSIX process group. Cleanup retains responsibility after root close.
If termination cannot be established, it retains the directory and reports a
separate diagnostic. Completed observations survive secondary teardown errors;
body failures retain their original cause and distinct cleanup diagnostics.

Final ordinary controls pass 16/16, along with package types and focused lint.
The real Electron receiving control, fixed seed 5007, runs five constructed
histories of `notice: filtered reload crosses peer commit after metadata` and
passes the existing shared product judgment. Removing only the group-absence
condition makes all four resistant-owner cases fail at directory removal;
the cooperative control still passes. The original SQLite reviewer independently
rechecked this repair and found no remaining R12 blocker within its scope.

```sh
pnpm --config.verifyDepsBeforeRun=false --dir packages/electron-db-sqlite-persistence exec vitest run --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false tests/atomic-subset-reload-harness.test.ts tests/atomic-subset-reload-process-tree.test.ts
```

Limits: POSIX processes that remain in the launcher's owned process group.
Deliberate group escape is outside this witness. Windows retains the existing
direct-child limit and has no new execution evidence. An unproved release
retains the database with a diagnostic. This test-support repair changes no
product behavior and supplies no I05 production GREEN.

## Exact tested sources

| Source | SHA-256 |
| --- | --- |
| `packages/convex-db-collection/tests/lazy-paging-load-outcome-oracle.property.test.ts` | `acf84a16ffe90b5baa2d77e28649857f4d22b6a32b3e13b2212f13f50a25a8df` |
| `packages/query-db-collection/tests/collection-publication-query-oracle.test.ts` | `10b80017217c8d25b258a6b01ef747149845cf5e28c56f23514416dbedd16e1e` |
| `packages/electron-db-sqlite-persistence/tests/atomic-subset-reload-electron-driver.ts` | `8d089dd4accb73e9b8fb41bb738a828a6cd527dec60872c0a0a398271db24acb` |
| `packages/electron-db-sqlite-persistence/tests/atomic-subset-reload-harness.test.ts` | `8290d759123eedc10de07d0b526d14c7d3f6dffc8f7cfc5d390f2f0aee932a6e` |
| `packages/electron-db-sqlite-persistence/tests/atomic-subset-reload-process-tree.test.ts` | `98dd103e5c82c4231f2e14d9fff121b97eddc30241a81f27b686e34b38b986e5` |

The parent recomputed all five current source hashes before recording these
results. Test-source growth and production size are separate: G01 adds 2,544
and 1,066 test-source bytes respectively; R12's support implementation grows
26 lines. Neither repair adds shipped production bytes.

## Oracle rubric outcomes for G01

R12 is ordinary instrument coverage, not an independent product oracle. Its
resource and failure-fidelity obligations are recorded above.

| Requirement | Evidence or limit |
| --- | --- |
| ORC-001 | Existing replay error identity and raw/compiled publication authority; no new product policy. |
| ORC-002 | Authored Error reference and existing independent row models; no production classifier supplies the expected result. |
| ORC-003 | Local prose explains error identity, per-history reach and semantic precedence beside the relevant comparisons. |
| ORC-004 | Existing legal grammars unchanged: Convex count 1–4, text length at most ten, both partial-write choices and turns 1–4; Query retains its resolve/reject/recovery grammar. Controls corrupt observations only. |
| ORC-005 | Actual direct subscriptions, compiled queries, QueryClient and Query adapter reach the stated failure/publication cuts. |
| ORC-006 | Eight copied-error and 14 missing-marker false greens preserved before repair; all 24 final bound controls reject their wrong observations. |
| ORC-007 | Existing IDs, fixed/random parity, seed, budgets and direct replay interface unchanged. No new path replay was required or run for this comparison-only change. |
| ORC-008 | No reference state-machine change; identity was omitted or erased only at comparison. |
| ORC-009 | Raw source publication, compiled complete result, waiter and last-error observations remain distinct. |
| ORC-010 | Semantic failure retains precedence over missing reach. Existing capture and cleanup remain; no universal cleanup claim. |
| ORC-011 | No new concrete shared row-model fault hypothesis; identity and omitted reach need no second row model. |
| ORC-012 | Exact-source evidence and independent follow-up recorded here; the whole-cluster gate remains open. |
| ORC-013 | Original versus same-message copied Error and each single-marker omission distinguish the promised boundaries. |
| ORC-014 | Controlled Convex core and actual QueryClient/adapter with controlled provider; no new provider claim or replaced receiving witness. |
| ORC-015 | All seven states retained per family and reached in both campaigns; generated outputs enforce their own markers. |
| ORC-016 | Existing `oracleProperty` registrations and bound calibrations only; no ordinary unit registrations added to oracle files. |
