# P6 Metadata PR #2303 Review Closeout and Bug-Class Audit

This review audits the unreviewed final semantic commits merged in
[PR #2303](https://github.com/TanStack/db/pull/2303) (`60ace06b` instrument
calibration and `12558a9d38` production fix introducing `runMetadataWriters`
and `keepsMetadata`, merged as `b190945965e2d7ed51bcc04885283961a5ad4c50`),
evaluates sister obligations under the same oracle owner
(`packages/db/tests/sync-metadata-session-oracle.ts`), and closes three
additional production defects and two enforcement gaps in the same bug class.

Base commit: `17518af99` (`fix: enforce package names and rename PowerSync
Direct collection (#2486)`).

## Lossless Item-by-Item Dispositions

| Role | Item | Current GitHub State | Disposition | Evidence / Reasoning |
| --- | --- | --- | --- | --- |
| Primary | [PR #2303](https://github.com/TanStack/db/pull/2303) (`fix(persistence): preserve run-only metadata on peer reloads`) | **MERGED** (`b19094596`) | **Audited & extended** | Unreviewed commit `12558a9d38` fixed `META-CI-051-S001` for unrelated peer notices, but left three defects in the same bug class (Bugs #1–#3 below) and two enforcement gaps (#2341 and `gap-report` refusal on ternary `owns`). All three defects and both enforcement gaps are now closed with oracle-first RED/GREEN evidence on controlled and native SQLite receivers. |
| Context | [Issue #2281](https://github.com/TanStack/db/issues/2281) (`Multi-tab Electric: a deleted row returns after a peer reset and deploys`) | **OPEN** | **Out of scope (broader Electric row-resurrection subsystem)** | Only the embedded `sync-metadata-session.persisted-peers-full` seed `654774679` metadata trace belongs to this owner; it remains pinned and green as `seedReinsertReloadReplay` across controlled and native SQLite (`sync-metadata-session.sqlite-seed-reinsert-reload-replay`). Broader multi-tab Electric deleted-row persistence remains owned separately. |
| Context | [Issue #2317](https://github.com/TanStack/db/issues/2317) (`SQLite persistence: peer row notice drops metadata for another row`) | **OPEN** | **Closed in code; broader class now closed too (awaiting maintainer closure)** | Its literal witness (`#2317 P8 source-facing metadata witness` in `sync-metadata-session.persisted-peers`) passes on `17518af99` and after our fixes. The adjacent same-key metadata-free peer update defect (Bug #1) and retired-demand core-held peer validation defect (Bug #3) in the same bug class are now fixed and covered by generated + constructed oracles. |
| Sister obligation | [Issue #2341](https://github.com/TanStack/db/issues/2341) (`Oracle: observe durable writes during sync-metadata read holds and abandonment`) | **OPEN** | **Closed in code (awaiting maintainer closure)** | `compareStoredMetadata` and `storedRows` now run on `readHold` grammars (`persisted-reads`, `persisted-reads-seeds`, `persisted-read-hold-durability`, `sqlite-read-hold-durability`). `SessionModel` defers durable storage commits until read-hold release and drops abandoned frames without touching durable storage. Permanent calibration in `sync-metadata-calibration.test.ts` rejects a wrong intermediate durable write followed by repair across read holds and abandonment. |
| Sister obligation | [Issue #2272](https://github.com/TanStack/db/issues/2272) (`Oracle: two persisted Collections over one SQLite database with real coordinators`) | **OPEN** | **Partially advanced; remains open for broader cross-host/multi-tab scope** | Native two-tab `node:sqlite` + `BrowserCollectionCoordinator` receiving now additionally exercises `rowUpdate` (Bug #1 in `sqlite-missing-row-metadata`) and read-hold / abandonment / failed-load baseline recovery (`sqlite-read-hold-durability`). Full general peer grammar, Chromium OPFS, Electron IPC, and follower-routing multi-tab schedules remain open under #2272. |

## Findings: Laws vs. Enforcement

Authority: decisions **D4, D5, D9, D11, D12, D13, D15, D16, D18, D19–D22** in
[2026-10-22-sync-metadata-session.md](2026-10-22-sync-metadata-session.md).

No accepted law needed revision. The root causes were **three missing
enforcement dimensions** in the oracle grammar/driver plus **three production
violations of existing laws** in `packages/db-sqlite-persistence-core/src/persisted.ts`:

### Bug #1 — Named metadata-free peer row update clobbers local/seed/D16 metadata (D5/D9/D11/D16/D18)

- **Root cause (`src/persisted.ts` `invalidateFromCommittedTxUnsafe`):**
  Every `txCommitted.changedRows` key was unconditionally recorded in
  `this.runMetadataWriters.set(key, 'peer')`, even when `txCommitted.rowMetadataMutations`
  was explicitly empty (`[]`), such as a peer `update` without metadata or equal
  `reinsert` without metadata. On subsequent reload, `keepsMetadata(key)`
  returned `false`, wiping D16 run-only metadata (`{"s":4}` → `<absent>`) or
  overwriting a held `DbClient` bare/metadata seed with stale cached storage
  (`{"cached":true}`).
- **Interaction with D13/D15 discovered during full peer campaign verification:**
  When an unknown-author full reload (`peer(..., 'reload')`) occurred while a
  key was shielded by a held `DbClient` seed (D13), and no local write
  re-established that key before a subsequent named `peer(key, 'rowUpdate')`
  ended the held seed, D15 requires unmasking storage's differing metadata
  (`peerWritesUnknown && !knownSincePeerWrites.has(key)`). `SessionModel` now
  models `peerWritesUnknown` + `knownSincePeerWrites` directly from D13/D15.
- **Repair:**
  - `src/persisted.ts` (`invalidateFromCommittedTxUnsafe`): only add
    `txCommitted.changedRows` keys to `runMetadataWriters` when
    `txCommitted.rowMetadataMutations === undefined` (legacy/minimal notices
    that omit the field); when `rowMetadataMutations` is present (all real
    coordinators emit an array, `[]` for metadata-free updates), only
    `deletedKeys` and `rowMetadataMutations` write row metadata.
  - `src/broadcast-coordinator.ts` (`publishCommittedTx`): normalize
    `rowMetadataMutations: tx.rowMetadataMutations ?? []` so real coordinator
    broadcasts always distinguish metadata-free updates from omitted fields.

### Bug #2 — Failed local `loadSubset` baseline recovery promotes cached seed metadata into a durable source write (D4/D9/D18)

- **Root cause (`src/persisted.ts` `prependHydrationRows`):**
  When a local `loadSubset` failed while a partial source `update` (without
  metadata) was buffered, `applyBufferedTransactionsWithBaselineUnsafe` called
  `prependHydrationRows`, which copied cached storage `metadata` onto
  `baselineOperations[i].metadata` AND wrote it into
  `openTransaction.rowMetadataWrites`. This:
  1. Emitted spurious `rowMetadataMutations` to SQLite/peers on a metadata-free update;
  2. Marked `runMetadataWriters` and core `appliedAdapterKeys`, causing later
     `DbClient` seeds to be rejected (violating D4/D9/D18); and
  3. Overwrote an already-present row's `DbClient` seed metadata (including bare
     `<absent>`) with stale cached storage metadata.
- **Repair:**
  - `src/persisted.ts` (`prependHydrationRows`, `seedBaselineMetadata`,
    `applyTransactionToCollection`): keep baseline cached metadata off
    `baselineOperations` and `openTransaction.rowMetadataWrites` (store it in
    `openTransaction.baselineMetadata`). Track keys whose durable baseline or
    `DbClient` seed has already been observed via failed-load recovery or
    seed-base handoff (`baselineHydratedKeys`, cleared on lifecycle reset in
    `setCollection`).
    Before `params.begin(...)` in `applyTransactionToCollection`, seed
    `baselineMetadata` into core via a zero-row-change `beginStorageRead`
    transaction only for keys not yet in `baselineHydratedKeys`, with absent
    row metadata, and where `keepsMetadata(key)` holds. This preserves atomic
    row publication, emits zero `rowMetadataMutations`, preserves `publicMetadata`
    for `failed-hydration-ordinary-partial`, never overwrites already-hydrated,
    bare-seeded, or late-seeded rows, and keeps core seed authority open to
    later `DbClient` seeds.

### Bug #3 — Retired on-demand validation ignores core-held accepted rows (D11/D15/D18)

- **Root cause (`src/persisted.ts` `reloadActiveSubsetsUnsafe`, `applyRowsToCollection`):**
  When all on-demand subsets were retired (`activeSubsets.size === 0`) while a
  core hold kept newly accepted rows out of `collection.base`:
  - `reloadActiveSubsetsUnsafe` checked `this.collection?.base.size` and
    iterated `this.collection?.base` instead of
    `this.collection!._state.acceptedSyncedEntries()`, skipping
    `validationSnapshot` completely when `base.size === 0`; and
  - `applyRowsToCollection` validated only `base?.keys()`, so a peer delete or
    update observed via `requiresFullReload: true` failed to delete/update
    core-held rows, letting deleted rows resurrect once the hold released.
- **Repair:**
  Use `this.collection._state.acceptedSyncedEntries()` in
  `reloadActiveSubsetsUnsafe` and `applyRowsToCollection`, mirroring
  `replaceCollectionSnapshot`. (Named `tx:committed` notices targeting a
  core-held key already route to `reloadActiveSubsets()` via
  `hasChangedPublicKey`, so `applyTargetedInvalidationUnsafe` required no edit.)

### Enforcement Gaps Closed

1. **Issue #2341 (`sync-metadata-session-oracle.ts`, drivers, calibration):**
   - `SessionModel` now tracks `deferredDurableFrames` during read holds,
     reverts abandoned commits without mutating `storage` or `durableTrace`,
     and records `durableTrace` snapshots at every durable commit boundary.
   - `compareStoredMetadata` and `storedRows` now run whenever
     `grammar.peers === true || grammar.readHold === true`.
   - New properties `sync-metadata-session.persisted-read-hold-durability` and
     `sync-metadata-session.sqlite-read-hold-durability` exercise all 10
     read-hold / abandonment / failed-load baseline recovery states across
     controlled and real `node:sqlite` + `BrowserCollectionCoordinator`.
   - Permanent calibration test in `sync-metadata-calibration.test.ts` proves
     a wrong intermediate durable write followed by repair during a read hold
     or abandonment is rejected.
2. **`pnpm gap-report` unblocked on `packages/db-sqlite-persistence-core`:**
   - Replaced dynamic ternary `owns` in `sync-metadata-missing-row-oracle.test.ts`
     with two inline `oracleProperty` calls carrying literal `owns` arrays,
     satisfying both `oracle-gaps` and `oracle/no-unit-test` / run-budget checks.

## Evidence Block

- **Law:** D4, D5, D9, D11, D12, D13, D15, D16, D18, D21, D22 in
  [2026-10-22-sync-metadata-session.md](2026-10-22-sync-metadata-session.md).
- **Reach (measured in both fixed and random campaigns):**
  - `sync-metadata-session.persisted-missing-row-metadata` &
    `sync-metadata-session.sqlite-missing-row-metadata`: 39 declared states
    (13 cases including `peer row update keeps metadata` × 3 peer paths), each
    reached 5/5 in constructed units and 8/8 in generated fixed/random units.
  - `sync-metadata-session.persisted-peers`, `-full`, `-on-demand`: new
    declared state `peer row update over a held seed` reached 5/5 in every
    constructed fixed/random campaign.
  - `sync-metadata-session.persisted-read-hold-durability` &
    `sync-metadata-session.sqlite-read-hold-durability`: 10 declared states
    (applied keep + repair × 2 seed forms, abandoned explicit write × 2 seed
    forms, failed read over seeded row × 2 seed forms, failed read unhydrated
    baseline recovery implicit keep & explicit metadata, failed read over
    unhydrated bare seed, and failed read after late metadata seed on an
    unhydrated row), each reached 1/1 in constructed fixed/random units and
    8/8 in generated fixed/random units on both controlled and native SQLite
    hosts.
  - `sync-metadata-session.persisted-retired-demand-held-rows`: 4 declared
    states (core-held row deleted by reload, updated by reload, metadata
    updated by notice, metadata kept on peer `rowUpdate`), each reached 8/8 in
    generated fixed/random units.
- **RED (on unchanged `17518af99` before any edit to `src/`):**
  - Bug #1 (controlled + native SQLite):
    `sync-metadata-missing-row-oracle.test.ts -t "fixed seed 2220037: every missing-row case"`
    — BOTH `persisted-missing-row-metadata` and `sqlite-missing-row-metadata`
    failed at step 7 (`peer(1,rowUpdate)`): `expected {"1":{"s":4},"2":"<absent>"}`,
    `actual {"1":"<absent>","2":"<absent>"}`.
  - Bug #1 (held seed, controlled):
    `sync-metadata-session-persisted-oracle.test.ts -t "fixed seed 2220018: peer row update over a held seed"`
    — failed at step 7 (`peer(1,rowUpdate)`): `expected {"1":"<absent>","2":{"s":2}}`,
    `actual {"1":{"cached":true},"2":{"s":2}}`.
  - Bug #2 (controlled):
    `sync-metadata-session-persisted-oracle.test.ts -t "fixed seed 2220039: read-hold"`
    — failed at step 8 (`release`) on `failed read over seeded row: implicit keep (metadata seed)`:
    `expected {"1":{"s":0},"2":"<absent>"}`, `actual {"1":{"cached":true},"2":"<absent>"}`.
  - Bug #2 (native SQLite):
    `sync-metadata-session-sqlite-oracle.test.ts -t "fixed seed 2220039: native SQLite read-hold"`
    — failed at step 5 (`seed`) on `failed read unhydrated baseline recovery: implicit keep`:
    `expected {"1":{"s":5},"2":"<absent>"}`, `actual {"1":{"cached":true},"2":"<absent>"}`.
  - Bug #3 (controlled):
    `sync-metadata-session-persisted-oracle.test.ts -t "fixed seed 2220041: every retired-demand"`
    — failed at step 5 (`peer(2,reload)`) on `core-held row deleted by peer reload`:
    `expected {"1":{"cached":true},"2":"<absent>"}`, `actual {"1":{"cached":true},"2":{"s":3}}`.
- **GREEN (after minimal fixes in `src/persisted.ts` and `src/broadcast-coordinator.ts`):**
  - Full `oracle-gaps` baseline across all 13 owning oracle files in
    `packages/db-sqlite-persistence-core`: **3,617/3,617 passed** (0
    nondeterministic across back-to-back determinism runs; includes
    `sync-metadata-session-persisted-oracle.test.ts` 333/333,
    `sync-metadata-session-sqlite-oracle.test.ts` 43/43,
    `sync-metadata-missing-row-oracle.test.ts` 20/20,
    `sync-metadata-recovery-oracle.test.ts` 9/9,
    `persisted-oracle.test.ts` 1,778/1,778, and
    `persisted-source-fifo-sqlite-oracle.test.ts` 574/574).
  - Companion & regression suites (`sync-metadata-calibration.test.ts`,
    `sync-metadata-write-work.test.ts`, `persisted-sync-metadata-session.test.ts`,
    `persisted-demand.test.ts`, `persisted-reload-metadata.test.ts`): **226/226
    passed** (including TS checks, new #2341 read-hold/abandonment calibration,
    and 0-`rowMetadataMutations` assertion for failed-load baseline recovery).
  - `packages/db` (`sync-metadata-session.test.ts`, `oracle-replay.test.ts`):
    **136/136 passed** (`sync-metadata-session-oracle.property.test.ts` 124/124
    also verified).
  - Direct replays verified for `sqlite-read-hold-durability`,
    `persisted-read-hold-durability`, and `persisted-retired-demand-held-rows`.
  - `pnpm lint:changed` (including `oracle/*` rules and run budgets): exited 0
    with zero errors/warnings.
- **Mutant / Gap Report (`pnpm gap-report --package packages/db-sqlite-persistence-core --source src/persisted.ts --seed 20261128`):**
  - Started with 69 changed-line mutants across `src/persisted.ts`. During
    streaming review, removed redundant guards/bookkeeping (reducing to 54
    changed-line mutants) and expanded `readHoldDurabilityBatch` from 8 to 10
    declared states to kill the 4 surviving `baselineHydratedKeys` /
    `rowMetadata.get(key)` mutants.
  - Across all 54 changed-line mutants (30 judged in the first scoped pass +
    24 judged in the final pass after the trim and 10-state expansion), **51/54
    are killed**:
    - Bug #1 (`invalidateFromCommittedTxUnsafe` `rowMetadataMutations === undefined`):
      `M3171` (`=== -> !==`) killed by `sync-metadata-session.persisted-missing-row-metadata`;
      `M3172` (`changedRows.map(...) -> undefined`) killed by `persisted-oracle.test.ts`.
    - Bug #2 (`seedBaselineMetadata`, `noteBaselineHydrated`, `applyToCollection`,
      `prependHydrationRows`): `M1712`, `M1718`, `M1720`, `M1728`, `M3791` all
      killed by `sync-metadata-session.persisted-read-hold-durability`;
      `M3776`–`M3781`, `M3788`–`M3790`, `M4211`, `M4214`, `M4234` all killed by
      `persisted-demand-coverage`, `persisted-source-fifo-sqlite-oracle`, and
      `sync-metadata-session.persisted-reads-seeds`.
    - Bug #3 (`reloadActiveSubsetsUnsafe`, `applyRowsToCollection`): `M3312`,
      `M3313`, `M3317` and all `acceptedSyncedEntries()` mutations killed.
  - Three mutants survived at `efdf808e7`. The follow-up review below
    records their dispositions:
    1. `M749` (`L2348` `this.baselineHydratedKeys.clear()` in `setCollection` —
       not-distinguished because `sync-metadata-session-oracle` is scoped to one
       sync run per history, same as adjacent `runWrittenKeys.clear()` /
       `runMetadataWriters.clear()`; kept to prevent cross-run state leaks on
       sync restart).
    2. `M3328` (`L5982` `acceptedEntries.length > 0 -> >= 0` in
       `reloadActiveSubsetsUnsafe` — direct rename of `main`'s pre-existing
       `collectionBaseSize > 0` empty-collection optimization guard).
    3. `M2147` (`L4287` `equalPersistedSnapshotValues(currentValue, durable.value) -> undefined`
       in `applyRowsToCollection` — direct rename of `main`'s pre-existing
       `base?.get(key)` equality short-circuit).
- **Limits:**
  - One sync run per history; restart/resume snapshots belong to the SQLite resume-snapshot and Electric resume owners.
  - Native SQLite receiving covers two real `BrowserCollectionCoordinator` tabs over one `node:sqlite` database in one process; Chromium OPFS, Electron IPC, and the full multi-tab general peer grammar remain open under `#2272`.
  - Retired-demand core-held validation (`persisted-retired-demand-held-rows`) is exercised on the controlled persisted driver (core optimistic holds are not yet wired into `createSQLiteDriver`).

## Validation work and row attribution

The prep-PR review added `persistence.accepted-row-validation` in
`persisted-oracle.test.ts` to judge two survivors from the earlier gap report.

- **Law.** An unchanged durable row is no source write under decision 15.
  A locally confirmed row keeps the attribution defined by
  [VirtualOrigin](../../reference/type-aliases/VirtualOrigin.md) after a complete
  subset read. After demand retires, an empty accepted baseline has no rows
  to validate. A peer rescan still supplies collection metadata.
- **Reach.** The fixed campaign at seed `2220043` generated 12 complete
  reads after a local confirmation, 7 empty retired demands, and 17 retired
  demands with an accepted row. Each corresponding construction reached its
  state five times in both fixed and random campaigns. Row keys and subset
  limits vary.
- **RED and mutants.** M2147 replaces the snapshot equality check with
  `undefined`. The complete-read construction failed at `after validation`
  with `$origin: 'remote'` where it owed `'local'` (seed `2220043`, path
  `0:0`). M3328 widens `acceptedEntries.length > 0` to `>= 0`. The
  empty-retired-demand construction failed at `retired row reads`: the
  adapter recorded one row read where the model owed zero (seed `2220043`,
  path `0:1:1`). Both exact production mutations were isolated in the test
  runner and rejected at their intended checkpoint.
- **GREEN.** `pnpm --filter @tanstack/db-sqlite-persistence-core exec vitest run tests/persisted-oracle.test.ts -t persistence.accepted-row-validation --coverage.enabled=false --maxWorkers=2`
  passed both campaigns and the wrong-observation controls.
- **Limits.** This campaign drives the production Collection and wrapper
  through a controlled storage adapter and coordinator. It observes the
  completed subset read or peer rescan. The metadata session campaigns judge
  core-held validation and the native SQLite receiving paths separately.

## Follow-up review

Row data and row metadata have separate authority under D4 and D5. A
metadata-free source update can claim the row. A later bare DbClient seed
can still clear its metadata. A failed read must preserve that absence when
it recovers the underlying durable row (D9 and D18).

- **RED.** On `efdf808e7`, the expanded
  `sync-metadata-session.persisted-read-hold-durability` campaigns fail at
  `release` after `begin upsert(1) commit seed(1,bare) hold begin upsert(1) commit release`.
  The source owes absent metadata for row 1 and reads `{"cached":true}`.
  The native receiver passes the same authored actions. Its real coordinator
  detects a stream gap and completes an unknown-authorship recovery before
  the late seed, so the authority premise differs.
- **Reach and GREEN.** The batch now crosses late bare, late metadata-bearing,
  and absent seeds. Run
  `pnpm --filter @tanstack/db-sqlite-persistence-core exec vitest run tests/sync-metadata-session-persisted-oracle.test.ts tests/sync-metadata-session-sqlite-oracle.test.ts -t read-hold-durability --coverage.enabled=false --maxWorkers=2`.
  The two campaigns passed 22 units. Each of 12 states reached 8/8 generated
  histories in each fixed and random campaign, 5/5 controlled constructions,
  and 1/1 native construction. The checker now derives reach from the executed
  actions. Removing the failed read while preserving its case label now
  fails both the constructed and generated units at the reach comparison.
- **Mutant.** Removing the check for accepted bare-seed metadata restores
  stale cached metadata under the controlled receiver. The oracle rejects it
  at the release checkpoint. The old runtime `baselineHydratedKeys` tracker
  is removed, including the clear that M749 mutated. Core tracks bare seed
  metadata independently of the seeded row.
- **Narrow reads.** A one-row read over 1,000 accepted rows previously
  enumerated all 1,000 accepted rows. The same probe enumerates zero on
  the repaired path. Full validation still takes an accepted-row snapshot,
  including rows held before publication.
- **M2147 and M3328.** See the validation work section above. An independent
  M2147 probe also shows an authority error: after an unrelated peer reload,
  a later DbClient seed can no longer replace the unchanged cached row.
- **Limits.** The new late-bare defect reproduces on the controlled
  no-gap schedule. The one-process native receiver still covers its own
  real coordinator schedule. Chromium OPFS, Electron IPC, and broader
  peer histories remain under #2272.

## CI and CodeRabbit review on PR #2493

The SQLite CI checkpoint `bb95320cd` reported a source read of stale
metadata. An unnamed reload compared row 1's cached metadata with storage
and found equality. A named metadata-free update then wrote row 1.
The next bare seed could supply row 1's metadata. A named notice for row 2
incorrectly caused another reload to restore row 1's older cached value.

D15 permits a differing durable value to establish source authority when
the read cannot determine its authorship. D18 preserves a seed's metadata
across a later named notice. The model and wrapper now remember when the
storage comparison resolves the earlier unknown observation for a key.
The observation leaves a held row seed's key unresolved when it skips
that key. The first later storage comparison can still receive its
differing durable metadata. A fresh unnamed notice can open a new unknown
observation.

- **RED.** The controlled replay at seed `1196262590` failed at step 3
  after `peer(2,reload) peer(1,rowUpdate) seed(1,bare) peer(2,row,keeps)`.
  The model owed absent metadata for row 1 and read `{"cached":true}`.
  The added observed-peer campaigns failed all ten selected units on the
  unchanged production code across the controlled and SQLite receivers.
- **Reach.** Each batch checks 24 states over three production paths and
  two seed forms. Named same-key and unrelated notices compare source
  metadata. Fresh unknown reads and held seeds that a named update
  releases test the neighboring decisions.
- **GREEN.** The original CI replay passes at its saved seed, path, and
  unit. The observed-peer campaigns pass 26 units, including the fixed
  history and the calibration that removes the named observation. Each
  declared state reaches one construction and eight generated histories
  on each host in each fixed and random campaign.
- **Mutant.** Removing the code that records a key's storage comparison
  restores the stale cached value in both receivers at the same checkpoint.

CodeRabbit reviewed `bb95320cd`. Its five findings had these dispositions:

| Item | Claim | Disposition and evidence |
| --- | --- | --- |
| CR1 | A bounded read rewrites an unchanged row and changes `$origin`. | Fixed. Seed `2220043`, path `0:1:1`, failed with `remote` where it owed `local`. The oracle crosses an unchanged row, changed row, and an equal row with changed authoritative metadata. The repair shares the same row comparison for bounded reads and full validation. |
| CR2 | The durable trace calibration accepts a checker that only counts snapshots. | Fixed. The count-only checker passed the original calibration. The new control changes an intermediate value at the same normalized trace length and preserves the final snapshot. The abandonment control still checks extra durable writes. |
| CR3 | A native diagnostic read can reject an already committed source apply. | Fixed in the driver. The native fixture induces the trace failure and verifies that the committed row and applied receipt survive. The diagnostic reports the failure separately. |
| CR4 | The native driver can wait forever when the request settles before it enters the read hold. | Fixed in the driver. The early-settlement fixture reports the missing read-hold premise. The normal path still waits for storage entry before advancing the history. |
| CR5 | The emitted-work test overlooks the legacy per-row `metadataChanged` flag. | Fixed. The negative control sets only that flag and the strengthened assertion rejects it. Both forms of durable metadata write are checked. |

All five findings were substantiated. CR1 required a product repair.
CR2–CR5 repaired the comparison or its test fixture. The SQLite compiler
also found an inference error in the restart oracle's input and resolved
plan. The explicit input and plan types pass the package's compiler.

### Follow-up findings on `044894673`

**CR6.** The retired-demand validation path received a changed durable row
and resolved its unknown observation. It omitted the row's new source
authority. An equal source reinsert then cleared its metadata. The
independent model owes a keep under D14, D15, and D18. The unchanged
cached row remains a seed, so an insert over it clears metadata.

The controlled oracle failed all four fixed and random campaign units at
the reinsert, before the repair. It expected `{"peer":{"s":1}}` and read
absence. The repaired oracle passed all 11 units. Both new states reached
five constructions and eight generated histories in each fixed and
random campaign. Removing the authority update restores the failure.
Removing the reinsert while keeping its label fails the reach comparison.
This retired-demand path uses the controlled receiver.

**CR7.** A source commit abandoned during failed-read recovery could reach
storage when an optimistic insert held publication. The old path skipped a
rejected receipt as if it were accepted. The wrapper now waits for the
acceptance facet of a held receipt before it persists the transaction, as
D21 and D22 require.

The added read-hold history starts an optimistic insert, fails a storage
read, and abandons a buffered partial update before core accepts it.
On the unchanged path, both fixed constructions failed. The controlled
receiver found the abandoned value in durable storage. Native SQLite
also published that value after the erroneous write produced recovery.
Both receivers check this overlap beside ordinary application and
abandonment histories at the existing run budgets.
The new state reaches eight generated histories in both fixed and random
campaigns per receiver. Five controlled constructions and one native
construction reach it. Skipping the acceptance receipt again makes both
fixed constructions fail at the original observations. The native SQLite
source FIFO and fixture suites also pass.

### Follow-up findings on `75e29053b`

D4 and D5 require partial row updates to retain their merge base when a
late hydration seed cannot supply the row. In the controlled receiver,
two source updates kept the cached field in durable storage. The old model
expected the second update to drop it if a seed arrived between the commits.
Both receivers submitted partial updates and kept the field. Native SQLite
observed the durable row through recovery before the seed, which also made
the old model's answer correct for that path.

The model now tests whether the seed supplied the row before allowing it
to displace the durable merge base. The existing read-hold campaign adds
unhydrated partial updates with an early seed, a late seed, and no seed.
Each state reaches eight generated histories per fixed and random campaign
on both receivers. Five controlled constructions and one native construction
reach each state in each campaign. A narrow early seed can still replace
the cached field. Explicit replacement and deletion still end the merge.
The old model failed seven controlled units with the new histories at fixed
seed `2220039` and in the random campaign. The same read-hold and retired-demand
campaigns pass after the model and classifier repairs.

| Item | Claim | Disposition and evidence |
| --- | --- | --- |
| CR8 | A source remove before commit can make the retired-demand classifier report a row held at the peer notice when it is already absent. | Fixed. The original classifier credited the legal remove case after the run completed. The calibration now rejects it and credits both the original upsert and an upsert that restores the removed row. The classifier checks the last row write in the construction's single held frame. |
| CR9 | An ignored late seed prevents the model from merging a partial update over the row in storage. | Fixed. The original model failed at the settled durable row on the controlled path. The early-seed, no-seed, and replacement controls passed. The added generated campaign compares the settled durable row on both receivers. |
| CR10 | An early mismatch can leave the controlled fixture's read, store, and optimistic insert gates closed. | Fixed. A temporary gate probe returned a deliberate source metadata mismatch before release. The old fixture left the read and optimistic insert waiting in one history and the durable store waiting in another. Both probes now observe their gates opening during cleanup. Successful settlement still observes its receipts. |

All three findings concerned the test instrument. The held-row result is
calibrated against completed legal histories. The durable-row result uses
the existing controlled and native receiving paths. The fixture probe
observes entry and release signals. CodeRabbit found two practical ways
the instrument could mislead and one real cleanup defect. Retain it as a
test reviewer. Its durable-row claim needed a separate receiving-path
check to distinguish the native recovery.

### Recovery after cleanup and restart

The glossary makes cleanup the end of the old sync run. D4, D9, and D18
govern the seed metadata the next run can recover from storage. The
`sync-metadata-session.persisted-restart-seed-metadata` campaign runs the
same independent session model twice on one Collection and adapter. It
uses public cleanup and waits for the next sync callback before beginning
the failed-read history. The old run supplies a bare seed, a seed with
metadata, or no seed. These actions leave the durable baseline intact.

- **Reach and GREEN.** The fixed campaign at seed `2220044` reached the
  three states in 4, 3, and 5 generated histories respectively. The random
  campaign reached them in 6, 5, and 1. Each constructed unit entered its
  named state five times per campaign. The check derives the seed form
  and failed-read premise from the actions that ran. Its calibration
  rejects a bare seed label that has no matching history. All 17 units passed with
  `pnpm --filter @tanstack/db-sqlite-persistence-core exec vitest run tests/sync-metadata-session-persisted-oracle.test.ts -t persisted-restart-seed-metadata --coverage.enabled=false --maxWorkers=2`.
- **Mutant.** A Vite source transform removes
  `bareHydratedMetadataKeys?.clear()` from core cleanup. The bare seed
  construction fails at the second run's release, seed `2220044`, path
  `0:0:0`. The model expects `{"cached":true}` for row 1, but the source reads
  absent metadata. The metadata-bearing and no-seed constructions still
  pass against that mutant. The test uses the same source-facing and
  durable comparisons as the read-hold campaign.
- **Limits.** This restart witness uses a controlled adapter and coordinator.
  Its scope stops at cleanup and restart of the same Collection object.
  Reload that retains public rows, native host restart, and SQLite resume
  belong to separate receiving paths.

### Fresh Collection between source commits

- **Law.** A fresh subscription can restore a committed row with its row
  metadata and read the collection metadata from that committed state.
  The [SQLite persistence guide](../../guides/sqlite-persistence.md) and
  decisions D9, D12, D17, and D18 supply the authority. The next source
  transaction begins after the fresh reader observes the first commit.
- **Reach.** The writer buffers one partial-update transaction behind a
  storage read. The generated histories vary the number of updates and
  cross keeping or writing row metadata with absent or written collection
  metadata. Each of the four cases reaches five constructed histories in
  each campaign. A real subscription supplies the fresh reader's row.
  The shared model predicts the committed prefix independently.
- **RED.** On `10f932004`, temporary SQLite faults changed only the
  first committed row or its collection metadata. A Collection on a
  separate connection received the bad value before the next commit
  repaired it. The previous session comparison accepted both faults.
  The row-metadata fault already failed the durable metadata comparison.
- **GREEN.** The new property, seed `2220046`, passes 21 units against
  the unchanged production code.
- **Mutant.** Separate faults in the first SQLite write now fail at
  `fresh Collection before the repair` for the row, row metadata, and
  collection metadata respectively. The property also calibrates the
  three restored values and the missing checkpoint.
- **Limits.** The reader and writer use separate connections to a
  file-backed Node SQLite cache in one process. The reader's source
  supplies no rows. The check judges a public restore between authored
  source transactions. It permits different internal SQL operations
  and covers this bounded read-hold history.

### Review of `6483d37b1`

The review identified four production defects. Its retired-demand example
also exposed the opposite defect under active demand. Native SQLite probes
found two further ways earlier authority hid a fresh recovery read. The
repairs preserve the existing decisions about source reads and hydration.

| Law and authority | Constructed reach in fixed and random campaigns | RED and passing control | Source mutant |
| --- | --- | --- | --- |
| An accepted recovery supplies the cached or newly observed durable metadata with the row. A rejected commit leaves neither object behind. D4, D9, D15, D18, D21. | `sqlite-baseline-acceptance`, seed `2220049`. Eight histories vary cached data, an unnamed peer reload, prior truncate, prior named set or clear, a deleted bare seed, a new durable clear, and cancellation. Each construction reached five histories per campaign. | `6483d37b1` lost the new metadata or left cached metadata after rejection. The ordinary cached recovery passed. With atomic recovery present, the prior named set and clear and the deleted bare seed still hid fresh durable metadata until the wrapper recognized the later unnamed peer observation. An older named value also hid a fresh durable clear. | An early standalone metadata commit fails the rejected-commit cut. Skipping metadata after unknown writes fails the accepted recovery cut. Preserving an old set or clear across a newer unknown observation fails the same cut. |
| An unnamed reload can establish authority for changed metadata while unchanged row data remains a seed. D4, D5, D9, D15, D18. | `sqlite-reload-object-authority`, seed `2220050`. Eight states cross active and retired demand, unchanged and changed whole rows, and a later source insert or hydration seed. Each construction reached five histories per campaign. | The active read treated a metadata-only change as a row write. Retired demand and genuinely changed rows passed. | Promoting the row on a metadata difference breaks a later insert or hydration seed. Preserving metadata with the row seed lets a later hydration seed replace the peer's metadata. |
| Cleanup ends that sync run's authority. A delayed old notice cannot change the next run's hydration result. Glossary, D4, D9, D15. | `sqlite-notice-across-restart`, seed `2220047`. Both restart schedules reached five constructed histories per campaign. | A full reload delayed before SQLite scope entry and resumed after restart made the next run reject a valid seed. Finishing the old notice before cleanup passed. | Removing the old-generation guard causes the new run to reject the seed. |
| A coordinator notification and a replay delta carry committed metadata, including the inline `PersistedTx` form. D9, D11, D18 and the persisted transaction contract. | `sqlite-coordinator-inline-metadata`, seed `2220048`. The histories include row-only, inline set and clear, an empty explicit list, explicit override and a later row delete. | SQLite stored the inline metadata. The receiving source kept the previous value and `pullSince` omitted the update. Row-only and explicit override controls passed. | Removing inline projection from the notice or the replay delta independently fails its own comparison. |

Run the native evidence with `pnpm --filter @tanstack/db-sqlite-persistence-core exec vitest run tests/sync-metadata-recovery-oracle.test.ts tests/sync-metadata-session-sqlite-oracle.test.ts --coverage.enabled=false --maxWorkers=2`.
The checks observe source reads, accepted rows, settled receipts, persisted
metadata, and replay payloads. The rejection probe also observed that the
recovered row never reached a public change subscriber. Internal SQL writes
within a commit can vary as long as these observable results hold.

The native and driver suites passed 217 tests, and the core session,
hydration authority and composition suites passed 206. The native fixture
scopes its broadcast channel by worker thread as well as process. A direct
probe with the earlier channel name received a message from an unrelated
worker. The two native oracle files passed 195 tests with the threads pool
after isolating the channel names.

Rebuild `@tanstack/db` before running the SQLite gap check after a core edit.
The gap runner reads the workspace dependency's built export. Its earlier
baseline loaded the old hydrated-metadata authority code, while plain Vitest
loaded the changed source. After rebuilding, both oracle files passed their
baseline and rejected all three selected mutants at seed `2220047`. The
first broad scan was stopped during baseline. The full mutation inventory
for the changed functions remains open.

The skipped-snapshot probe admitted a hydration seed while the reload awaited
collection metadata. It issued no row snapshot and kept the row and its
metadata. The unchanged-row comparison in the session model already predicted
the retired-demand result. The missing history was a metadata change with an
identical whole row on the active path. The separate model above judges the
two objects from their observed values. The full reload still enumerates
accepted rows and can read the entire store. The review established this cost
without establishing a work bound. The native histories do not cover Chromium
OPFS, Electron IPC, or arbitrary peer interleavings.

### Changed-function sweep follow-up

The fixed-seed `persisted-peers` campaign reproduced a source-authority
regression after 115 histories at seed `2220018`. A named peer write
supplied the same value as a held seed. The next hydration seed replaced
that source row. D11 gives the named write authority even when the values
agree. D15 leaves an equal row open to hydration when a reload carries
unknown authorship. Active replacement and retired-demand validation now
apply that distinction. The original generated history also remains as a
fixed regression in the controlled campaign.

- **Reach.** `sqlite-reload-object-authority` crosses active and retired
  demand, named row writes and unknown reloads, equal and changed rows, and
  three follow-ups. They are an equal source insert, a late hydration seed,
  and a hydration seed while the reload is held. All 24 constructions reach
  five times per campaign. The named history first establishes the peer
  position, then sends a supported raw `PersistedTx` with a row operation.
  An equal source re-insert can persist metadata alone, which would miss
  this antecedent.
- **RED and GREEN.** The controlled witness failed at settlement because
  row 2 carried a later seed's fields. Native SQLite reproduced the loss of
  peer metadata on re-insert under active and retired demand. The repaired
  controlled generated unit passed. The native recovery and typed-reopen
  files passed all 180 tests. The independent expected type records in the
  reopen oracle now cover each inline metadata mutation in replay, while
  retaining the explicit metadata on its own key.
- **Held checkpoint.** The source's metadata getter sees accepted peer work.
  `DbClient.dehydrate()` still exports the applied cache. After the hold
  releases, the late seed may supply the row if the reload left that object
  unclaimed. The peer's changed metadata survives in either case. Removing
  the pending metadata authority override let that seed replace the peer's
  metadata, which the native oracle rejected.
- **Core checkpoint.** `db-client-hydration.held-metadata-authority` covers
  a held source write or seed followed by a bare or metadata-bearing seed.
  The D5 reference fold judges the accepted metadata and the applied row.
  The four states reach five constructed histories per campaign. The new
  histories reject five lookup mutants that both the earlier core cases and
  native recovery cases accepted, including one that gives a held seed the
  same authority as a source write.
- **Detailed replay checkpoint.** The reload authority oracle adds 18
  states for missed row and metadata-only notices. It drops the notice at
  one receiver, then lets a later real peer notice expose the gap. The
  receiver's optional replay response supplies SQLite's recorded deltas.
  D5 and D11 govern the next insert or seed. All 135 tests in the property
  passed. At seed `2220047`, the gap tool rejected dropping replay
  application, dropping a delta, dropping its row list, and dropping its
  metadata list. Native Browser coordinator responses supply the keys for
  the ordinary reload path.
  The metadata-only delta also writes collection metadata. The source getter
  checks it after recovery and after the insert or seed. The gap tool rejects
  dropping that field. Replay now builds only the invalidation payload. The
  sequence and transaction identifiers belong to the stream envelope.
- **Restart during replay.** The restart witness also waits with a detailed
  response ready and restarts the receiving Collection before SQLite scope
  entry. Removing the generation check before a delta lets the old metadata
  claim the row in the new run. The witness rejects that result. The next
  iteration and the check after the scope already handle a restart during
  delta application, so the duplicate check at the end of the loop is gone.
- **Reentrant checkpoint.** A subscriber accepts a truncate and then
  submits a seed before its callback returns. The seed names an existing
  or unseen key. The independent D5 fold rejects restoration of either key
  after settlement. `db-client-hydration.queued-truncate-authority` passed
  all 11 tests. At seed `2220047` the gap tool rejected the change that
  ignores a pending source truncate. On the controlled SQLite path, the
  on-demand reset oracle also rejected dropping the applied truncate's
  kept seed keys.
- **Recovery checkpoint.** Cleanup in the row-key callback rejects the
  source receipt with `AbortError` and leaves recovery metadata absent. An
  explicit source set or clear beats the recovered metadata. A late seed
  can replace recovered cache metadata or unchanged absence. It keeps a
  changed value supplied by an unresolved peer read. Direct source mutants
  for these rules fail the appropriate constructions. The installed runner
  rejected five corresponding operator mutants at seed `2220047`, with all
  118 tests in its recovery-file baseline passing. The cached recovery also
  reports an unexpected error on the source receipt as a law violation.
  Removing optional access to the bare seed marker fails on that receipt.
- **Peer request checkpoint.** A row-only delete is also a valid persisted
  transaction. The real coordinator must accept it and the receiver must
  observe the removal. The fixture records errors from the initial adapter
  commit, peer request or replay read as law violations. Removing optional
  access to the inline metadata map made the delete fail at that checkpoint.
  All 33 tests in the inline metadata property passed. At seed `2220047`, the
  property rejected all 30 operator mutants in
  `getPersistedTxRowMetadataMutations`.
- **Runner.** The thread and fork baselines in core both reported `Digest
  already called` in four oracle files. Their `afterAll` reach assertions
  ran after the capture harness finalized the last test's hash. In a scratch
  copy of the pinned gap tool, the matcher only records while a test runs.
  The reach assertions still ran. The isolated 1,689-test oracle baseline
  then passed, followed by all 69 files in the restarted core baseline.
  The runner then spent its time copying growing lists of reaching tests.
  A second scratch change builds each list in place. Both tools produced
  identical ordered indexes from the same 1,200 synthetic test records.
- **Limits.** The public witnesses observe core and Node SQLite paths. The
  scoped results do not establish closure over all changed functions.

### Changed-function mutation status

The focused runs account for 346 core and 960 SQLite operator candidates at
seed `2220047`. The inventory excludes the duplicate replay check and unused
envelope fields removed above. The SQLite run includes the receiving
invalidation method whose parameter now uses the smaller payload. The
focused owner runs and the direct native witnesses reject all 17 mutants
anchored in changed core lines. The broader owner results are still needed
for survivors in both packages. A timeout, a skipped path or a setup error
supplies no evidence of closure.

Two SQLite gap candidates replace `return false` with `return undefined`
after a lifecycle change in `recoverFromSeqGapUnsafe`. The only caller
checks the result for truthiness, so both values stop the old notice at the
same checkpoint. These are the returns after the replay scope and after the
fallback reload. The corresponding stable anchors still need an explicit
maintainer allowance under the repository's gap ratchet.

### Shared SQLite read resolver

- **Law.** D5 and D15 give row data and row metadata their own authority.
  D13 keeps a held row seed until a source writes the row. D18 keeps the
  metadata this run knows across a cache read. A named peer metadata clear
  settles prior uncertainty about metadata. The next read can still find
  a changed row. Under D21, a recovered update and its metadata become
  visible at the source transaction's receipt.
- **Reach.** The native campaigns construct a missed notice after a named
  metadata clear, and a named metadata write before the first demand for a
  changed row. Each fixed and random construction reaches its case five
  times. The clear case compares the source metadata getter at the applied
  receipt and compares the durable metadata after settlement. The demand
  case compares the row and metadata after a later DbClient seed.
- **RED.** With the expanded recovery oracle and the resolver from
  `bf1364aec`, `vitest run tests/sync-metadata-recovery-oracle.test.ts
  -t 'cached baseline after a named metadata clear|named metadata clear survives'`
  failed at the receipt observation. The metadata getter exposed the
  durable value from the notice this run missed. An older unknown reload
  had left the key unresolved even after the later named clear.
- **GREEN.** The shared resolver chooses row and metadata edits once for
  subset reads, retired-demand validation, and replacement. The named peer
  metadata edit settles only metadata. At seed `2220047`, the two new
  constructions, their regression, and the baseline generated campaigns
  pass. A later unknown notice can still supply the durable metadata.
- **Mutant.** Omitting the evidence from a named metadata edit restores
  the wrong value at the receipt. Treating a named metadata edit as
  evidence about the row lets a late seed replace the changed row.
  Ignoring the earlier metadata writer also resurrects the cleared
  value at the receipt. The native oracle rejects all three variations.
- **Limits.** The new clear and first-demand histories use Node SQLite and
  two Browser coordinators. They read the source getter, dehydrate, and
  settled SQLite data. They do not inspect private SQL statements.

The inline metadata property now includes a receiver with no row demand.
Its source must read the named inline metadata even though it cannot reload
the row. All 36 tests in that property pass at seed `2220047`. Both dropping
the notice's metadata field and replacing its value with `undefined` fail at
the receiving source getter while SQLite and replay still hold the value.

The same seed passed 225 core checks, 836 SQLite recovery, replacement and
source-order checks, and 139 selected validation and reload checks.
The real Chromium OPFS reload witness and all 30 Chromium Query receiving
checks passed on separate runs.

The native reload property also constructs a durable metadata clear with
active and retired demand, unchanged and changed rows, and the same three
follow-up actions. All 174 checks passed at the same seed. Skipping the
stored clear broke the source getter or the later seed comparison in both
demand paths.

The reload property also covers a named write that delivers row data and
collection metadata together. All 210 checks passed. Dropping the
collection metadata failed the source getter comparison with active and
retired demand.

The recovery method uses a bare return when interrupted and returns `true`
on success. Its caller already tests whether the result is truthy. The
earlier `false` return anchors are gone, and the replay and restart checks
pass with the same seed.

### A skipped row snapshot leaves accepted rows in place

- **Law.** D13 and D15 limit a read's authority to the rows it covers.
  A complete snapshot can establish row absence. A metadata-only read
  preserves the rows the Collection has already accepted.
- **Reach.** The validation oracle holds the collection metadata read while
  DbClient supplies a row. A prior named row notice distinguishes one
  history from the same schedule without that notice. A third history reads
  a complete empty snapshot after a durable deletion. The fixed and random
  constructions each reach these states five times.
- **RED.** At seed `2220047`, `vitest run tests/persisted-oracle.test.ts
  -t 'persistence.accepted-row-validation'` reported that the Collection
  lost the row after the metadata-only read. The comparison during the
  read had already observed the row.
- **GREEN.** All 36 validation checks pass. A skipped snapshot supplies
  no validation input. A complete empty snapshot still removes the absent
  row. Both reads apply collection metadata.
- **Mutant.** Replacing a skipped snapshot with an empty array again
  removes the late seed. The generated and fixed histories reject it.
  Accessing a skipped snapshot's rows directly makes the next source
  receipt reject. The same oracle catches this at the public receipt,
  and rejects it in the scoped gap report.
- **Limits.** The phased history uses the real persisted wrapper and
  DbClient with a controlled adapter and coordinator. It covers no-demand
  validation after demand retires.
