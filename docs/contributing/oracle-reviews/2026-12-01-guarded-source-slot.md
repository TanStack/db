# Guarded source-slot acceptance: unchanged-production evidence

The law is truthful guarded acceptance. A distinct immutable source transaction
ending at a genuinely new complete source position must either establish that
complete durable result before its guarded receipt fulfills, or reject before
candidate acceptance. This fault witness does not require supporting two
independent sequence allocators. Exact immutable-ID replay and a different ID
for the same complete source position remain idempotent success controls.

Authority: RFC #1659 invariant 7, the glossary's complete source-progress-token
identity, the November 25 source-publication decision, and AGENTS.md's requirement
to reject contradictory collaborator signals before success. The shared model,
grammar, comparison, and recorder are `guarded-source-slot-oracle.ts`,
`guarded-source-slot-campaign-oracle.ts`, and `guarded-source-slot-driver.ts` in
`packages/db-sqlite-persistence-core/tests/`.

The recorder first establishes Q through one real persisted Collection. The next
source callback supplies a fresh position; only the test's coordinator boundary
replaces that position with Q's occupied slot. It preserves the new immutable ID
and source effects. Actual source receipts, every candidate publication, durable
rows/token, journal identity/version, exact replay, and a fresh lawful
continuation/cold restore are observed. Both correct durable application and
preacceptance rejection are allowed; no error code or recovery design is pinned.

## Complete Node and real OPFS execution

The full property ran on native Node SQLite and real Chromium OPFS with a real
`BrowserWASQLiteDriver`. Each host selected all 52 registered units, with one
worker. Node and OPFS ran sequentially. Both fixed and random campaigns retained
12 generated runs, seed 50077, all eleven constructed profiles, and their five
bases. Random seeds were -1242082203 (Node) and -992916781 (OPFS).

| Result per host | Count | Meaning |
| --- | --- | --- |
| Semantic guarded-receipt RED | 14 | Six explicit successor-fault profiles under both fixed and random campaigns, plus both generated units. |
| Blocked calibration | 8 | Six successor reach controls and two wrong-result controls whose selected clean baseline already fails. No mutant-kill credit. |
| Passing normal campaign units | 10 | Six duplicate-control units and four original independent-successor diagnostic units. |
| Passing calibrations | 6 | Five reachable-profile omission controls and the duplicate-acknowledgement corruption. |
| Passing determinism | 14 | Eleven constructed and three generated observations reproduce; this does not make their product result correct. |

Thus 104 units executed: 28 semantic REDs, 16 blocked calibrations, and 60 passes.
No selected test failed through timeout, setup, missing premise, or cleanup.
The original independent-coordinator successor profiles remain diagnostic; their
passes establish no independent-allocator support promise.

Every semantic RED reaches `guarded source receipt`, law `truthful guarded
acceptance`. The minimized observation fulfills the receipt and publishes the
successor while SQLite keeps Q/token `head`, version 1 and one journal row, with
no candidate ID. The recorder confirms a fresh incoming position, actual slot
substitution, different IDs at the occupied slot, retained first ID, and exact
replay. Some named profile inputs shrink to a neighboring source shape; their
minimized examples must not be represented as five measured successful reaches
of every originally named shape. Each passing normal construction reports five
bases. Failed campaigns provide counterexamples, not completed reach budgets.

## Reproduction and source identity

Unset all four `TANSTACK_DB_ORACLE_{PROPERTY,SEED,PATH,UNIT}` replay variables.
Run the complete properties:

```sh
pnpm --config.verifyDepsBeforeRun=false --dir packages/db-sqlite-persistence-core exec vitest run --config vite.config.ts --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false tests/sqlite-resume-snapshot-oracle.test.ts -t '^sqlite-resume\.guarded-source-slot(?: | > )'
pnpm --config.verifyDepsBeforeRun=false --dir packages/browser-db-sqlite-persistence exec vitest run --config vitest.adapter-oracles.config.ts --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false e2e/electric-resume-authority-sdk-oracle.browser.test.ts -t '^sqlite-resume\.guarded-source-slot\.opfs(?: | > )'
```

The frozen execution checkout had base commit
`d3aec600e2ab62cc622a9dbeb0c4b3251e3a2a7f` plus the oracle/receiver edits. All 338
production-file hashes and every recorded test/configuration input hash matched
before and after execution. Tested shared-module SHA-256 values:

- Model/grammar: `9082c81cb738fbab069bfd5da9d660a5223aed9b2ec11305edf6c986983432aa`.
- Campaign/comparison: `2faff16eadfe5c3d5580b4799417fd21c44e01635dee9ca0579e8927c66aab59`.
- Driver: `80bc663982553bba620253017d6847d20f6f31b884be5505e62437a0058c1039`.

The retained task evidence contains all 44 failed units separately, including
each raw report, property, unit, and the seed, path, counterexample, and replay
coordinates the framework supplies. This is oracle-first RED evidence. Production GREEN, defect-mutant
rejection, the eight blocked calibrations, and changed-function gap closure
remain pending. The evidence covers no provider SDK, elected Browser collision,
Electron source-progress bridge, optimism, arbitrary transport, or allocator
recovery promise.
