/**
 * This oracle owns the SQLite core adapter's resume-snapshot promises: which
 * cache generations it retains, what a managed resume read returns at its
 * claim's expiry, how a resume token follows its baseline, and what startup
 * keeps, checked on SQLite's retained contents and each snapshot. It owns
 * `src/sqlite-core-adapter.ts`.
 *
 * ```ts
 * adapter.rotateCacheGeneration(...); adapter.releaseCacheGenerationClaim(id)            // → retired storage remains exactly while a live claim or the current head reaches it
 * adapter.loadResumeSnapshot(managedTarget, { includeRows, rowKeys })                    // → the requested rows and metadata while the in-transaction claim is live; rejects once it has expired
 * adapter.claimCacheGeneration(id), a later peer claim taken before that read            // → the peer keeps the same durable rows and metadata
 * adapter.applyCommittedTx(target, { sourceProgress: { key, previous }, ... })           // → loadResumeSnapshot(target).sourceProgressCompatible false from a previous that breaks the lineage until a truncate replaces it
 * createCollection(persistedCollectionOptions({ id, getKey, persistence: { adapter } })) // → keeps the managed persisted baseline at local-only startup
 * ```
 *
 * Each `oracleProperty` below carries its own comment: retained generations
 * under release, expiry and renewal; the managed read held before its claim
 * query, with typed `rowKeys` projection; resume-token lineage; and startup
 * through held metadata and hydration snapshots. The driver runs the real
 * `SQLiteCorePersistenceAdapter` over `node:sqlite`. The file also registers
 * the ordinary committed-transaction work oracle
 * (`ordinary-transaction-work-oracle.ts`) over this owner.
 */
import fc from 'fast-check'
import { describe, expect } from 'vitest'
import { IR, createCollection } from '@tanstack/db'
import { withReceivingDiagnostics } from '../../db/tests/receiving-diagnostics'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-config'
import {
  retainOracleCleanupObservation,
  withOracleCleanup,
} from '../../db/tests/oracle-cleanup'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import {
  SQLiteCorePersistenceAdapter,
  createPersistedTableName,
  encodePersistedStorageKey,
  persistedCollectionOptions,
} from '../src'
import { runSeedContinuation } from './source-progress-seed-continuation-driver'
import {
  registerSeedContinuationProperty,
  seedContinuationReceivingCalibrations,
} from './source-progress-seed-continuation-oracle'
import {
  checkPrefixAuthority,
  prefixAdditionalKey,
  prefixAuthorityModel,
  prefixAuthorityReached,
  prefixDeepConstructions,
  prefixLosses,
  prefixRequestedKeys,
} from './source-prefix-authority-oracle'
import { recordGuardedSourceSlot } from './guarded-source-slot-driver'
import { registerGuardedSourceSlot } from './guarded-source-slot-campaign-oracle'
import { createSourcePrefixReadRecorder } from './source-prefix-read-recorder'
import { runOrdinaryTransactionWorkOracle } from './ordinary-transaction-work-oracle'
import { checkResumeRowProjection } from './resume-row-projection-oracle'
import {
  closeDatabasePreservingPrimary,
  createDriver,
  deferred,
  expectStartupRows,
  reachCheckpoint,
} from './sqlite-resume-snapshot-support'
import type {
  PrefixAuthorityHistory,
  PrefixAuthorityResult,
} from './source-prefix-authority-oracle'
import type { SQLiteDriver } from '../src'
import type { Collection, LoadSubsetOptions } from '@tanstack/db'
import type { Observation } from '../../db/tests/oracle-config'
import type { GuardCollisionResult } from './guarded-source-slot-oracle'

// Node 22 omits node:sqlite from builtinModules, which Vitest uses to
// externalize imports in jsdom. Load the real built-in directly.
const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)

describe(`SQLite resume snapshots`, () => {
  // Retired storage is reachable from live cache claims; the current head is
  // always reachable even after its last claim expires. The independent model
  // treats release as removal and expiry as a half-open time cut. A collection
  // operation is the GC checkpoint: wall-clock passage alone does no SQLite
  // work. The bounded grammar makes three generations, varies zero/two rows,
  // and independently releases, expires, or renews claims on both retired
  // generations. Cuts immediately before and at each renewed expiry enforce
  // half-open claim lifetimes. It excludes concurrent writes and a fourth
  // rotation. The comparison checks exact retained row, tombstone, resume,
  // and key contents; physical tables and native indexes; every
  // generation-scoped catalog; and surviving claim identities.
  type RetiredStorageHistory = {
    oldClaim: `release` | `expire` | `renew`
    middleClaim: `release` | `expire` | `renew`
    rowCount: 0 | 2
    checkAtMs: 1_170 | 1_190 | 1_209 | 1_210 | 1_229 | 1_230
  }
  const expectedRetainedGenerations = (
    history: RetiredStorageHistory,
  ): ReadonlyArray<number> => [
    ...(history.oldClaim === `renew` && history.checkAtMs < 1_210 ? [0] : []),
    ...(history.middleClaim === `renew` && history.checkAtMs < 1_230
      ? [1]
      : []),
    2,
  ]
  const assertRetiredStorageHistory = async (
    history: RetiredStorageHistory,
  ): Promise<void> => {
    const database = new DatabaseSync(`:memory:`)
    let primaryFailure: unknown
    let now = 1_000
    try {
      const adapter = new SQLiteCorePersistenceAdapter({
        driver: createDriver(database),
        cacheGenerationClaimTtlMs: 100,
        now: () => now,
      })
      const logicalId = `bounded-retired-storage`
      const first = await adapter.claimCacheGeneration(logicalId)
      now = 1_020
      const oldPeer = await adapter.claimCacheGeneration(logicalId)
      const generations = [first]
      const seedStorage = async (
        generation: number,
        claim: typeof first,
      ): Promise<string> => {
        const rows = Array.from({ length: history.rowCount }, (_, index) => ({
          id: `g${generation}-row-${index}`,
        }))
        await adapter.applyCommittedTx(
          {
            kind: `managed`,
            storageCollectionId: claim.storageCollectionId,
            claimId: claim.claimId,
          },
          {
            txId: `g${generation}-seed`,
            term: generation + 1,
            seq: 1,
            rowVersion: 1,
            cacheGenerationClaimId: claim.claimId,
            truncate: true,
            mutations: [
              ...rows.map((row) => ({
                type: `insert` as const,
                key: row.id,
                value: row,
              })),
              {
                type: `delete` as const,
                key: `g${generation}-gone`,
                value: { id: `g${generation}-gone` },
              },
            ],
            collectionMetadataMutations: [
              { type: `set`, key: `resume`, value: `g${generation}-cursor` },
            ],
          },
        )
        const signature = `g${generation}-index`
        await adapter.ensureIndex(
          {
            kind: `managed`,
            storageCollectionId: claim.storageCollectionId,
            claimId: claim.claimId,
          },
          signature,
          { expressionSql: [`row_version`] },
          { cacheGenerationClaimId: claim.claimId },
        )
        const index = database
          .prepare(
            `SELECT index_name FROM persisted_index_registry
             WHERE collection_id = ? AND signature = ?`,
          )
          .get(claim.storageCollectionId, signature) as { index_name: string }
        return index.index_name
      }
      const indexes = [await seedStorage(0, first)]
      const seededContents: Array<{
        rows: Array<Record<string, unknown>>
        tombstones: Array<Record<string, unknown>>
        metadata: Array<Record<string, unknown>>
        expectedKeys: Array<Record<string, unknown>>
      }> = []
      const captureContents = (physicalId: string) => ({
        rows: database
          .prepare(
            `SELECT key, value, metadata, row_version FROM "${createPersistedTableName(physicalId, `c`)}" ORDER BY key`,
          )
          .all() as Array<Record<string, unknown>>,
        tombstones: database
          .prepare(
            `SELECT key, value, row_version, deleted_at FROM "${createPersistedTableName(physicalId, `t`)}" ORDER BY key`,
          )
          .all() as Array<Record<string, unknown>>,
        metadata: database
          .prepare(
            `SELECT key, value FROM collection_metadata WHERE collection_id = ? ORDER BY key`,
          )
          .all(physicalId) as Array<Record<string, unknown>>,
        expectedKeys: database
          .prepare(
            `SELECT key FROM collection_expected_keys WHERE collection_id = ? ORDER BY key`,
          )
          .all(physicalId) as Array<Record<string, unknown>>,
      })
      seededContents.push(captureContents(first.storageCollectionId))
      now = 1_040
      const middle = await adapter.rotateCacheGeneration(
        logicalId,
        first.claimId,
      )
      generations.push(middle)
      now = 1_060
      const middlePeer = await adapter.claimCacheGeneration(logicalId)
      indexes.push(await seedStorage(1, middle))
      seededContents.push(captureContents(middle.storageCollectionId))
      now = 1_080
      const current = await adapter.rotateCacheGeneration(
        logicalId,
        middle.claimId,
      )
      generations.push(current)
      indexes.push(await seedStorage(2, current))
      seededContents.push(captureContents(current.storageCollectionId))

      now = 1_110
      if (history.oldClaim === `release`) {
        await adapter.releaseCacheGenerationClaim(oldPeer.claimId)
      } else if (history.oldClaim === `renew`) {
        await oracleAssertion(
          `expect( await adapter.renewCacheGenerationClaim( oldPeer.storageCollectionId, oldPeer.claimId, ), ).`,
          async () =>
            expect(
              await adapter.renewCacheGenerationClaim(
                oldPeer.storageCollectionId,
                oldPeer.claimId,
              ),
            ).toBe(1_210),
        )
      }
      now = 1_130
      if (history.middleClaim === `release`) {
        await adapter.releaseCacheGenerationClaim(middlePeer.claimId)
      } else if (history.middleClaim === `renew`) {
        await oracleAssertion(
          `expect( await adapter.renewCacheGenerationClaim( middlePeer.storageCollectionId, middlePeer.claimId,`,
          async () =>
            expect(
              await adapter.renewCacheGenerationClaim(
                middlePeer.storageCollectionId,
                middlePeer.claimId,
              ),
            ).toBe(1_230),
        )
      }
      now = history.checkAtMs
      // Any collection operation may sweep. The new claim also proves that
      // collection of retired storage cannot displace the current head.
      const checkpointClaim = await adapter.claimCacheGeneration(logicalId)
      oracleAssertion(
        `expect(checkpointClaim.storageCollectionId).toBe( current.storageCollectionId, )`,
        () =>
          expect(checkpointClaim.storageCollectionId).toBe(
            current.storageCollectionId,
          ),
      )
      const retained = new Set(expectedRetainedGenerations(history))
      const expectedClaims = [
        ...(history.oldClaim === `renew` && now < 1_210
          ? [
              {
                claimId: oldPeer.claimId,
                physicalId: first.storageCollectionId,
              },
            ]
          : []),
        ...(history.middleClaim === `renew` && now < 1_230
          ? [
              {
                claimId: middlePeer.claimId,
                physicalId: middle.storageCollectionId,
              },
            ]
          : []),
        ...(now < 1_180
          ? [
              {
                claimId: current.claimId,
                physicalId: current.storageCollectionId,
              },
            ]
          : []),
        {
          claimId: checkpointClaim.claimId,
          physicalId: current.storageCollectionId,
        },
      ].sort((left, right) => left.claimId.localeCompare(right.claimId))
      const actualClaims = database
        .prepare(
          `SELECT claim_id AS claimId, physical_id AS physicalId
           FROM cache_generation_claim WHERE logical_id = ? ORDER BY claim_id`,
        )
        .all(logicalId)
      oracleAssertion(`expect(actualClaims).toEqual(expectedClaims)`, () =>
        expect(actualClaims).toEqual(expectedClaims),
      )
      const scopedCatalogs = [
        `cache_generation`,
        `collection_registry`,
        `collection_version`,
        `collection_reset_epoch`,
        `applied_tx`,
        `collection_metadata`,
        `collection_expected_keys`,
        `persisted_index_registry`,
        `leader_term`,
      ]
      for (const [generation, claim] of generations.entries()) {
        const physicalId = claim.storageCollectionId
        const shouldExist = retained.has(generation)
        const rowTable = createPersistedTableName(physicalId, `c`)
        const tombstoneTable = createPersistedTableName(physicalId, `t`)
        for (const name of [
          rowTable,
          tombstoneTable,
          `${rowTable}_row_version_idx`,
          `${tombstoneTable}_row_version_idx`,
          indexes[generation]!,
        ]) {
          oracleAssertion(`generation ${generation}: physical ${name}`, () =>
            expect(
              database
                .prepare(`SELECT name FROM sqlite_master WHERE name = ?`)
                .get(name),
              `generation ${generation}: physical ${name}`,
            ).toEqual(shouldExist ? { name } : undefined),
          )
        }
        for (const catalog of scopedCatalogs) {
          const column =
            catalog === `cache_generation` ? `physical_id` : `collection_id`
          const count = database
            .prepare(
              `SELECT COUNT(*) AS count FROM ${catalog} WHERE ${column} = ?`,
            )
            .get(physicalId) as { count: number }
          oracleAssertion(`generation ${generation}: ${catalog}`, () =>
            expect(count.count, `generation ${generation}: ${catalog}`).toBe(
              shouldExist
                ? catalog === `collection_expected_keys`
                  ? history.rowCount
                  : 1
                : 0,
            ),
          )
        }
        if (shouldExist) {
          oracleAssertion(
            `expect(captureContents(physicalId)).toEqual( seededContents[generation], )`,
            () =>
              expect(captureContents(physicalId)).toEqual(
                seededContents[generation],
              ),
          )
        }
      }
      await adapter.releaseCacheGenerationClaim(checkpointClaim.claimId)
    } catch (error) {
      primaryFailure = error
      throw error
    } finally {
      closeDatabasePreservingPrimary(database, primaryFailure)
    }
  }
  oracleProperty({
    id: `sqlite-resume.retired-storage.cases`,
    law: {
      statement: `Retired storage remains exactly while a live cache claim or current head makes it reachable.`,
      authority: `Existing SQLite resume-snapshot contract and docs/contributing/oracle-coverage.md SQLite persistence owner.`,
      limits: `The unchanged finite histories and SQLite observation cuts.`,
    },
    owns: [`src/sqlite-core-adapter.ts`],
    histories: [
      {
        oldClaim: `renew`,
        middleClaim: `renew`,
        rowCount: 2,
        checkAtMs: 1_170,
      },
      {
        oldClaim: `release`,
        middleClaim: `renew`,
        rowCount: 0,
        checkAtMs: 1_170,
      },
      {
        oldClaim: `renew`,
        middleClaim: `release`,
        rowCount: 2,
        checkAtMs: 1_190,
      },
      {
        oldClaim: `expire`,
        middleClaim: `expire`,
        rowCount: 0,
        checkAtMs: 1_190,
      },
      {
        oldClaim: `renew`,
        middleClaim: `renew`,
        rowCount: 2,
        checkAtMs: 1_209,
      },
      {
        oldClaim: `renew`,
        middleClaim: `renew`,
        rowCount: 2,
        checkAtMs: 1_210,
      },
      {
        oldClaim: `renew`,
        middleClaim: `renew`,
        rowCount: 2,
        checkAtMs: 1_229,
      },
      {
        oldClaim: `renew`,
        middleClaim: `renew`,
        rowCount: 2,
        checkAtMs: 1_230,
      },
    ] as const,
    driver: (history: RetiredStorageHistory, observe) =>
      recordAssertionJudgment(
        `sqlite-resume.retired-storage.cases`,
        history,
        observe,
        () =>
          ((...args: Parameters<typeof assertRetiredStorageHistory>) => {
            return assertRetiredStorageHistory(...args)
          })(history),
      ),
    model: recordedAssertionJudgment,
    check: forwardAssertionJudgment,
    timeout: 30000,
  })
  const retiredStorageHistory = fc.record({
    oldClaim: fc.constantFrom<RetiredStorageHistory[`oldClaim`]>(
      `release`,
      `expire`,
      `renew`,
    ),
    middleClaim: fc.constantFrom<RetiredStorageHistory[`middleClaim`]>(
      `release`,
      `expire`,
      `renew`,
    ),
    rowCount: fc.constantFrom<RetiredStorageHistory[`rowCount`]>(0, 2),
    checkAtMs: fc.constantFrom<RetiredStorageHistory[`checkAtMs`]>(
      1_170,
      1_190,
      1_209,
      1_210,
      1_229,
      1_230,
    ),
  })
  oracleProperty({
    id: `sqlite-resume.retired-storage`,
    law: {
      statement: `Retired generations remain exactly while a live cache claim or current head makes them reachable.`,
      authority: `Existing SQLite resume-snapshot contract and docs/contributing/oracle-coverage.md SQLite persistence owner.`,
      limits: `The unchanged three-generation grammar, retained contents and half-open clock cuts.`,
    },
    owns: [`src/sqlite-core-adapter.ts`],
    histories: {
      arbitrary: retiredStorageHistory,
      runs: 24,
      fixedSeeds: [2069],
    },
    driver: (history: RetiredStorageHistory, observe) =>
      recordAssertionJudgment(
        `sqlite-resume.retired-storage`,
        history,
        observe,
        () => assertRetiredStorageHistory(history),
      ),
    model: recordedAssertionJudgment,
    check: forwardAssertionJudgment,
    timeout: 30000,
  })

  // A resume snapshot may pass its preliminary claim check and then wait to
  // enter SQLite's read transaction. The independent claim rule compares the
  // transaction's clock cut with that claim's expiry: a live claim reads its
  // requested rows and metadata; an expired claim rejects without a snapshot.
  // A later-acquired peer claim remains live in both histories and must keep
  // the same durable rows and metadata. The grammar varies zero-to-three rows
  // to distinguish empty from partial snapshots, and row inclusion to expose
  // unwanted row reads. Peer acquisition time varies an independent expiry;
  // the peer stays live throughout this bounded grammar. The read clock cut
  // distinguishes live, exactly expired, and later reads for the first claim.
  // Both claims address one physical ID. A peer acquired after the read, or
  // expired before its own read, is not a legal history here. The six fixed
  // histories reconstruct both row-inclusion options at exact expiry.
  // Holding the real transaction before its claim query makes the second
  // check, rather than the wrapper's later publication guard, the checkpoint.
  // rowKeys is a materialization hint at the generic adapter boundary. The
  // concrete SQLite adapter promises exact typed-key projection while the
  // same atomic read still certifies collection-wide resume facts. Keys below
  // deliberately differ from value.id. These histories also cross a four-
  // binding query cap, duplicate keys and includeRows:false precedence.
  const rowSelections = [
    `all`,
    `empty`,
    `missing`,
    `one`,
    `many`,
    `duplicates`,
    `mixed`,
    `own-key`,
    `over-bindings`,
    `position-only`,
    `positive-zero`,
    `negative-zero`,
    `zero-pair`,
  ] as const
  type RowSelection = (typeof rowSelections)[number]
  type ManagedClaimReadHistory = {
    elapsedMs: number
    includeRows: boolean
    peerDelayMs: number
    rowCount: number
    rowSelection?: RowSelection
    typedKeys?: boolean
    bindingCap?: boolean
    rowLabel?: string
  }
  const assertManagedClaimReadHistory = async (
    {
      elapsedMs,
      includeRows,
      peerDelayMs,
      rowCount,
      rowSelection = `all`,
      typedKeys = false,
      bindingCap = false,
      rowLabel = ``,
    }: ManagedClaimReadHistory,
    observe?: (checkpoint: string, value: unknown) => void,
    scanAllThenFilter = false,
  ): Promise<void> => {
    // The independent model uses half-open claim intervals. The peer's
    // interval starts later, so the first claim may expire while it stays live.
    const startAtMs = 1_000
    const claimTtlMs = 100
    const firstExpiresAtMs = startAtMs + claimTtlMs
    const peerClaimsAtMs = startAtMs + peerDelayMs
    const peerExpiresAtMs = peerClaimsAtMs + claimTtlMs
    const readAtMs = firstExpiresAtMs + elapsedMs
    const firstClaimCanRead = readAtMs < firstExpiresAtMs
    oracleAssertion(
      `expect(peerClaimsAtMs).toBeLessThan(firstExpiresAtMs)`,
      () => expect(peerClaimsAtMs).toBeLessThan(firstExpiresAtMs),
    )
    oracleAssertion(
      `expect(readAtMs).toBeGreaterThanOrEqual(peerClaimsAtMs)`,
      () => expect(readAtMs).toBeGreaterThanOrEqual(peerClaimsAtMs),
    )
    oracleAssertion(`expect(readAtMs).toBeLessThan(peerExpiresAtMs)`, () =>
      expect(readAtMs).toBeLessThan(peerExpiresAtMs),
    )
    const rows = Array.from({ length: rowCount }, (_, index) => ({
      id: `retained-${index}`,
      title: `Warm peer row ${index}${rowLabel ? `: ${rowLabel}` : ``}`,
    }))
    const keyedRows = rows.map((value, index) => ({
      key: rowSelection.includes(`zero`)
        ? index === 0
          ? 0
          : index === 1
            ? -0
            : `0`
        : typedKeys
          ? index === 0
            ? 1
            : index === 1
              ? `1`
              : `stored-third`
          : value.id,
      value,
      metadata:
        index === 0
          ? { cached: true, ...(rowLabel ? { label: rowLabel } : {}) }
          : index === 1
            ? null
            : undefined,
    }))
    const storageKeys = keyedRows.map(({ key }) => key)
    const rowKeys =
      rowSelection === `positive-zero`
        ? [0]
        : rowSelection === `negative-zero`
          ? [-0]
          : rowSelection === `zero-pair`
            ? [0, -0]
            : rowSelection === `all`
              ? undefined
              : rowSelection === `empty`
                ? []
                : rowSelection === `missing`
                  ? [`absent`]
                  : rowSelection === `duplicates`
                    ? [
                        storageKeys[0] ?? `absent`,
                        storageKeys[1] ?? `absent`,
                        `absent-a`,
                        `absent-b`,
                        storageKeys[0] ?? `absent`,
                      ]
                    : rowSelection === `mixed` ||
                        rowSelection === `position-only`
                      ? [1, `1`]
                      : rowSelection === `own-key`
                        ? [storageKeys[2] ?? `absent`]
                        : rowSelection === `over-bindings`
                          ? [
                              1,
                              `1`,
                              ...Array.from(
                                { length: 8 },
                                (_, i) => `absent-${i}`,
                              ),
                            ]
                          : rowSelection === `many`
                            ? storageKeys.slice(0, 2)
                            : [storageKeys[0] ?? `absent`]
    const projectionInput = { storedRows: keyedRows, includeRows, rowKeys }
    // Preserve the inherited fixture assertion on its original path. New
    // typed-key projections use the shared unordered relation comparison.
    const legacyRowOrder =
      rowSelection === `all` && !typedKeys && !bindingCap && rowLabel === ``

    const database = new DatabaseSync(`:memory:`)
    let primaryFailure: unknown
    let now = startAtMs
    const baseDriver = createDriver(database)
    const transactionEntered = deferred()
    const releaseTransaction = deferred()
    let holdTransaction = false
    let observeHeldRead = false
    let metadataReads = 0
    let rowReads = 0
    let materializedRows = 0
    const heldStatements: Array<{
      type: `query` | `run` | `exec`
      sql: string
      params?: ReadonlyArray<unknown>
    }> = []
    let rowTable = ``
    let observedStorageId = ``
    const driver: SQLiteDriver = {
      ...baseDriver,
      ...(bindingCap ? { maxBoundParameters: 8 } : {}),
      transaction: (operation) =>
        baseDriver.transaction(async (transactionDriver) => {
          if (holdTransaction) {
            holdTransaction = false
            transactionEntered.resolve()
            await releaseTransaction.promise
          }
          return operation({
            ...transactionDriver,
            // Setup transactions keep the root cap. The judged read receives
            // a tighter loan, so using only the root cap is distinguishable.
            ...(bindingCap
              ? { maxBoundParameters: observeHeldRead ? 4 : 8 }
              : {}),
            query: async <T>(sql: string, params?: ReadonlyArray<unknown>) => {
              const isRowDataRead =
                observeHeldRead &&
                sql.includes(rowTable) &&
                /^\s*SELECT\b/i.test(sql)
              if (observeHeldRead) {
                heldStatements.push({ type: `query`, sql, params })
                if (sql.includes(`FROM collection_metadata`)) metadataReads++
                if (sql.includes(rowTable)) rowReads++
              }
              // This mutant preserves returned values while retaining the
              // original full materialization cost beneath the adapter API.
              const data =
                isRowDataRead && scanAllThenFilter && rowKeys !== undefined
                  ? await transactionDriver.query<T>(
                      `SELECT key, value, metadata, row_version FROM "${rowTable}"`,
                    )
                  : await transactionDriver.query<T>(sql, params)
              if (isRowDataRead)
                materializedRows += data.filter(
                  (row) =>
                    row !== null &&
                    typeof row === `object` &&
                    `key` in row &&
                    `value` in row,
                ).length
              if (isRowDataRead && scanAllThenFilter && rowKeys !== undefined) {
                const encoded = new Set(rowKeys.map(encodePersistedStorageKey))
                return data.filter(
                  (row) =>
                    row !== null &&
                    typeof row === `object` &&
                    `key` in row &&
                    typeof row.key === `string` &&
                    encoded.has(row.key),
                )
              }
              return data
            },
            run: (sql, params) => {
              if (observeHeldRead) {
                heldStatements.push({ type: `run`, sql, params })
              }
              return transactionDriver.run(sql, params)
            },
            exec: (sql) => {
              if (observeHeldRead) heldStatements.push({ type: `exec`, sql })
              return transactionDriver.exec(sql)
            },
          })
        }),
    }
    const adapter = new SQLiteCorePersistenceAdapter({
      driver,
      cacheGenerationClaimTtlMs: claimTtlMs,
      now: () => now,
    })
    let read: ReturnType<typeof adapter.loadResumeSnapshot> | undefined
    try {
      const logicalId = `held-resume-second-check`
      const first = await adapter.claimCacheGeneration(logicalId)
      const storageId = first.storageCollectionId
      observedStorageId = storageId
      // The model does not use the adapter's returned expiry to decide whether
      // this read is legal.
      oracleAssertion(`expect(first.expiresAtMs).toBe(firstExpiresAtMs)`, () =>
        expect(first.expiresAtMs).toBe(firstExpiresAtMs),
      )
      rowTable = createPersistedTableName(storageId, `c`)
      const resume = { offset: `warm-peer-offset` }
      await adapter.applyCommittedTx(
        {
          kind: `managed`,
          storageCollectionId: storageId,
          claimId: first.claimId,
        },
        {
          txId: `seed`,
          term: 1,
          seq: 1,
          rowVersion: 1,
          cacheGenerationClaimId: first.claimId,
          rowMetadataMutations: keyedRows
            .filter(({ metadata }) => metadata !== undefined)
            .map(({ key, metadata }) => ({
              type: `set` as const,
              key,
              value: metadata,
            })),
          mutations: keyedRows.map(({ key, value }) => ({
            type: `insert` as const,
            key,
            value,
          })),
          collectionMetadataMutations: [
            { type: `set`, key: `resume`, value: resume },
          ],
        },
      )
      now = peerClaimsAtMs
      const warm = await adapter.claimCacheGeneration(logicalId)
      oracleAssertion(`expect(warm.storageCollectionId).toBe(storageId)`, () =>
        expect(warm.storageCollectionId).toBe(storageId),
      )
      oracleAssertion(`expect(warm.claimId).not.toBe(first.claimId)`, () =>
        expect(warm.claimId).not.toBe(first.claimId),
      )
      oracleAssertion(`expect(warm.expiresAtMs).toBe(peerExpiresAtMs)`, () =>
        expect(warm.expiresAtMs).toBe(peerExpiresAtMs),
      )

      holdTransaction = true
      observeHeldRead = true
      // A variable keeps the optional proposal structurally assignable before
      // production knows rowKeys; the unchanged adapter reaches a semantic RED.
      const readOptions = {
        includeRows,
        rowKeys,
        cacheGenerationClaimId: first.claimId,
      }
      read = adapter.loadResumeSnapshot(
        {
          kind: `managed`,
          storageCollectionId: storageId,
          claimId: first.claimId,
        },
        readOptions,
      )
      void read.catch(() => undefined)
      await reachCheckpoint(
        transactionEntered.promise,
        `resume transaction before its claim check`,
      )
      now = readAtMs
      releaseTransaction.resolve()
      const generationStatements = () =>
        heldStatements.filter(
          ({ sql, params }) =>
            sql.includes(rowTable) ||
            sql.includes(observedStorageId) ||
            params?.includes(observedStorageId),
        )
      let successfulSnapshot:
        Awaited<ReturnType<typeof adapter.loadResumeSnapshot>> | undefined
      if (!firstClaimCanRead) {
        await oracleAssertion(
          `expect(read).rejects.toThrow( 'Persisted cache claim is no longer active', )`,
          () =>
            expect(read).rejects.toThrow(
              `Persisted cache claim is no longer active`,
            ),
        )
        oracleAssertion(`expect(generationStatements()).toHaveLength(1)`, () =>
          expect(generationStatements()).toHaveLength(1),
        )
        oracleAssertion(
          `expect(generationStatements()[0]).toMatchObject({ type: 'query' })`,
          () =>
            expect(generationStatements()[0]).toMatchObject({ type: `query` }),
        )
        oracleAssertion(
          `expect(generationStatements()[0]?.sql).toContain( 'cache_generation_claim', )`,
          () =>
            expect(generationStatements()[0]?.sql).toContain(
              `cache_generation_claim`,
            ),
        )
        oracleAssertion(`expect(metadataReads).toBe(0)`, () =>
          expect(metadataReads).toBe(0),
        )
        oracleAssertion(`expect(rowReads).toBe(0)`, () =>
          expect(rowReads).toBe(0),
        )
      } else {
        const snapshot = await read
        successfulSnapshot = snapshot
        if (
          typedKeys &&
          rowCount === 3 &&
          bindingCap &&
          (rowSelection === `position-only` ? !includeRows : includeRows)
        )
          observe?.(`reach`, `key projection ${rowSelection}`)
        oracleAssertion(
          `expect(generationStatements()[0]).toMatchObject({ type: 'query' })`,
          () =>
            expect(generationStatements()[0]).toMatchObject({ type: `query` }),
        )
        oracleAssertion(
          `expect(generationStatements()[0]?.sql).toContain( 'cache_generation_claim', )`,
          () =>
            expect(generationStatements()[0]?.sql).toContain(
              `cache_generation_claim`,
            ),
        )
        const rowJudgment = checkResumeRowProjection(
          projectionInput,
          snapshot,
          undefined,
          materializedRows,
        )
        oracleAssertion(`requested typed storage rows and work`, () =>
          expect(
            rowJudgment,
            rowJudgment.kind === `violation`
              ? rowJudgment.difference
              : undefined,
          ).toEqual({ kind: `pass` }),
        )
        if (legacyRowOrder)
          oracleAssertion(`unfiltered snapshot rows`, () =>
            expect(snapshot.rows.map(({ value }) => value)).toEqual(
              includeRows ? rows : [],
            ),
          )
        if (bindingCap)
          oracleAssertion(`row queries respect the binding cap`, () =>
            expect(
              heldStatements
                .filter(({ sql }) => sql.includes(rowTable))
                .every(({ params }) => (params?.length ?? 0) <= 4),
            ).toBe(true),
          )
        oracleAssertion(
          `expect(snapshot.collectionMetadata).toEqual([ { key: 'resume', value: resume }, ])`,
          () =>
            expect(snapshot.collectionMetadata).toEqual([
              { key: `resume`, value: resume },
            ]),
        )
        oracleAssertion(`expect(metadataReads).toBeGreaterThan(0)`, () =>
          expect(metadataReads).toBeGreaterThan(0),
        )
        if (includeRows && (rowKeys === undefined || rowKeys.length > 0)) {
          oracleAssertion(`expect(rowReads).toBeGreaterThan(0)`, () =>
            expect(rowReads).toBeGreaterThan(0),
          )
        } else if (!includeRows) {
          oracleAssertion(`expect(rowReads).toBe(0)`, () =>
            expect(rowReads).toBe(0),
          )
        }
      }
      observeHeldRead = false
      const peerSnapshot = await adapter.loadResumeSnapshot(
        {
          kind: `managed`,
          storageCollectionId: storageId,
          claimId: warm.claimId,
        },
        {
          cacheGenerationClaimId: warm.claimId,
        },
      )
      if (successfulSnapshot)
        oracleAssertion(
          `key projection preserves atomic resume certification`,
          () =>
            expect(
              checkResumeRowProjection(
                projectionInput,
                successfulSnapshot,
                peerSnapshot,
                materializedRows,
              ),
            ).toEqual({ kind: `pass` }),
        )
      if (legacyRowOrder)
        oracleAssertion(
          `expect(peerSnapshot.rows.map(({ value }) => value)).toEqual(rows)`,
          () =>
            expect(peerSnapshot.rows.map(({ value }) => value)).toEqual(rows),
        )
      oracleAssertion(
        `expect(peerSnapshot.collectionMetadata).toEqual([ { key: 'resume', value: resume }, ])`,
        () =>
          expect(peerSnapshot.collectionMetadata).toEqual([
            { key: `resume`, value: resume },
          ]),
      )
    } catch (error) {
      primaryFailure = error
      throw error
    } finally {
      releaseTransaction.resolve()
      await Promise.allSettled([read])
      closeDatabasePreservingPrimary(database, primaryFailure)
    }
  }

  oracleProperty({
    id: `sqlite-resume.managed-claim-read.cases`,
    law: {
      statement: `Managed resume reads use their in-transaction claim expiry and leave a later live peer intact.`,
      authority: `Existing SQLite resume-snapshot contract and docs/contributing/oracle-coverage.md SQLite persistence owner.`,
      limits: `The unchanged finite histories and SQLite observation cuts.`,
    },
    owns: [`src/sqlite-core-adapter.ts`],
    histories: [
      { clockCut: `before expiry`, elapsedMs: -1, includeRows: false },
      { clockCut: `before expiry`, elapsedMs: -1, includeRows: true },
      { clockCut: `at expiry`, elapsedMs: 0, includeRows: false },
      { clockCut: `at expiry`, elapsedMs: 0, includeRows: true },
      { clockCut: `after expiry`, elapsedMs: 1, includeRows: false },
      { clockCut: `after expiry`, elapsedMs: 1, includeRows: true },
    ],
    driver: (
      history: { clockCut: string; elapsedMs: number; includeRows: boolean },
      observe,
    ) =>
      recordAssertionJudgment(
        `sqlite-resume.managed-claim-read.cases`,
        history,
        observe,
        () =>
          (({ elapsedMs, includeRows }) => {
            return assertManagedClaimReadHistory({
              elapsedMs,
              includeRows,
              peerDelayMs: 50,
              rowCount: 1,
            })
          })(history),
      ),
    model: recordedAssertionJudgment,
    check: forwardAssertionJudgment,
    timeout: 30000,
  })

  const managedClaimReadHistory = fc.record({
    elapsedMs: fc.constantFrom(-9, -1, 0, 1, 9),
    includeRows: fc.boolean(),
    peerDelayMs: fc.integer({ min: 10, max: 80 }),
    rowCount: fc.integer({ min: 0, max: 3 }),
    rowSelection: fc.constantFrom(...rowSelections),
    typedKeys: fc.boolean(),
    bindingCap: fc.boolean(),
    rowLabel: fc.string({ maxLength: 12 }),
  })
  const requiredKeySelection = new WeakMap<ManagedClaimReadHistory, string>()
  const keyedConstructions = rowSelections.flatMap((selection) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `key projection ${selection} construction ${index + 1}`,
      enters: [`key projection ${selection}`],
      build: (history: ManagedClaimReadHistory): ManagedClaimReadHistory => {
        const built = {
          ...history,
          rowSelection: selection,
          typedKeys: true,
          bindingCap: true,
          rowCount: 3,
          // Keep randomized payloads, peer timing and both valid live cuts.
          elapsedMs: history.elapsedMs < 0 ? history.elapsedMs : -1,
          includeRows: selection !== `position-only`,
        }
        requiredKeySelection.set(built, `key projection ${selection}`)
        return built
      },
    })),
  )
  oracleProperty({
    id: `sqlite-resume.managed-claim-read`,
    law: {
      statement: `Managed resume reads use their in-transaction claim expiry, project requested typed storage keys in SQLite without changing atomic resume certification, and leave a later live peer intact.`,
      authority: `Existing SQLite resume-snapshot contract; additive rowKeys option's specified SQLite projection semantics introduced by this repair; docs/contributing/oracle-coverage.md SQLite persistence owner.`,
      limits: `Zero-to-three stored rows, typed keys independent of value.id, a four-binding query cap, inclusion and claim expiry at the held SQLite transaction cut. Generic adapters may return extra rows for the hint; this exact projection law belongs to SQLiteCore.`,
    },
    owns: [`src/sqlite-core-adapter.ts`],
    histories: {
      arbitrary: managedClaimReadHistory,
      runs: 30,
      fixedSeeds: [2056],
      states: rowSelections.map((selection) => `key projection ${selection}`),
      constructed: keyedConstructions,
    },
    driver: (history: ManagedClaimReadHistory, observe) =>
      recordAssertionJudgment(
        `sqlite-resume.managed-claim-read`,
        history,
        observe,
        () => assertManagedClaimReadHistory(history, observe),
      ),
    model: recordedAssertionJudgment,
    check: (history, trace, judgment) => {
      if (judgment.kind !== `pass`) return judgment
      const state = requiredKeySelection.get(history)
      if (
        state &&
        !trace.some(
          (entry) => entry.checkpoint === `reach` && entry.value === state,
        )
      )
        return violation(
          `key projection reach`,
          `missing ${state}`,
          `key projection reach`,
        )
      return judgment
    },
    calibrations: [
      ...keyedConstructions.map((builder) => ({
        name: `${builder.name} cannot omit its state`,
        history: { constructed: builder.name },
        law: `key projection reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((entry) => entry.checkpoint !== `reach`),
      })),
      {
        name: `rejects a full SQL read hidden behind filtered output`,
        history: { constructed: `key projection one construction 1` },
        law: `sqlite-resume.managed-claim-read`,
        difference: `rowKeys query materialized 3 stored rows; expected 1`,
        driver: (history, observe) =>
          recordAssertionJudgment(
            `sqlite-resume.managed-claim-read`,
            history,
            observe,
            () => assertManagedClaimReadHistory(history, observe, true),
          ),
      },
    ],
    timeout: 30000,
  })

  const startupHistoryArbitrary = fc.record({
    baselineSize: fc.integer({ min: 1, max: 3 }),
    transition: fc.constantFrom(
      `none` as const,
      `managed-insert` as const,
      `raw-delete` as const,
    ),
  })

  const assertStartupHistory = async (history: {
    baselineSize: number
    transition: `none` | `managed-insert` | `raw-delete`
  }) => {
    const database = new DatabaseSync(`:memory:`)
    let primaryFailure: unknown
    let releaseInitialSnapshot = () => {}
    let collection:
      Collection<{ id: string; title: string }, string> | undefined
    try {
      const driver = createDriver(database)
      const collectionId = `generated-local-startup`
      const adapter = new SQLiteCorePersistenceAdapter({ driver })
      const baselineRows = Array.from(
        { length: history.baselineSize },
        (_, index) => ({
          id: `baseline-${index}`,
          title: `baseline-${index}`,
        }),
      )
      await adapter.applyCommittedTx(
        { kind: `eager`, collectionId: collectionId },
        {
          txId: `seed`,
          term: 1,
          seq: 1,
          rowVersion: 1,
          truncate: true,
          mutations: baselineRows.map((row) => ({
            type: `insert` as const,
            key: row.id,
            value: row,
          })),
        },
      )

      const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
      const reachedInitialSnapshot = deferred()
      const reachedHydrationSnapshot = deferred()
      const initialSnapshotRelease = deferred()
      releaseInitialSnapshot = initialSnapshotRelease.resolve
      let snapshotCalls = 0
      const runInHydrationScope = adapter.runInHydrationScope.bind(adapter)
      adapter.runInHydrationScope = (task) =>
        runInHydrationScope((scopedAdapter) =>
          task({
            ...scopedAdapter,
            loadResumeSnapshot: async (...args) => {
              const snapshot = await scopedAdapter.loadResumeSnapshot(...args)
              snapshotCalls++
              if (snapshotCalls === 1) {
                reachedInitialSnapshot.resolve()
                await initialSnapshotRelease.promise
              } else if (snapshotCalls === 2) {
                reachedHydrationSnapshot.resolve()
              }
              return snapshot
            },
          }),
        )

      collection = createCollection(
        persistedCollectionOptions<{ id: string; title: string }, string>({
          id: collectionId,
          startSync: false,
          getKey: (row) => row.id,
          persistence: { adapter },
        }),
      )
      collection.startSyncImmediate()
      await reachCheckpoint(
        reachedInitialSnapshot.promise,
        `generated local startup metadata snapshot`,
      )

      const managedRow = {
        id: `managed`,
        title: `managed-during-startup`,
      }
      let managedPersistence: Promise<unknown> | undefined
      let managedPersistenceSettled = false
      if (history.transition === `managed-insert`) {
        managedPersistence = collection.insert(managedRow).when(`settled`)
        void managedPersistence.then(
          () => {
            managedPersistenceSettled = true
          },
          () => {
            managedPersistenceSettled = true
          },
        )
        for (let attempt = 0; attempt < 20; attempt++) {
          await Promise.resolve()
        }
        oracleAssertion(`expect(managedPersistenceSettled).toBe(false)`, () =>
          expect(managedPersistenceSettled).toBe(false),
        )
      } else if (history.transition === `raw-delete`) {
        const tableName = createPersistedTableName(collectionId, `c`)
        await driver.run(`DELETE FROM "${tableName}" WHERE key = ?`, [
          encodePersistedStorageKey(baselineRows[0]!.id),
        ])
      }

      releaseInitialSnapshot()
      await managedPersistence
      await collection.stateWhenReady()
      await reachCheckpoint(
        reachedHydrationSnapshot.promise,
        `generated local startup hydration snapshot`,
      )
      const visibleRows = Array.from(collection.values(), ({ id, title }) => ({
        id,
        title,
      })).sort((left, right) => left.id.localeCompare(right.id))
      const expectedRows =
        history.transition === `raw-delete`
          ? []
          : [
              ...baselineRows,
              ...(history.transition === `managed-insert` ? [managedRow] : []),
            ].sort((left, right) => left.id.localeCompare(right.id))

      oracleAssertion(`startup rows`, () =>
        expectStartupRows(visibleRows, expectedRows),
      )
      if (history.transition === `managed-insert`) {
        const durableRows = (
          await loadResumeSnapshot({
            kind: `eager`,
            collectionId: collectionId,
          })
        ).rows
          .map(({ value }) => value)
          .sort((left, right) =>
            String(left.id).localeCompare(String(right.id)),
          )
        oracleAssertion(`expect(durableRows).toEqual(expectedRows)`, () =>
          expect(durableRows).toEqual(expectedRows),
        )
      }
      if (history.transition === `raw-delete`) {
        await oracleAssertion(
          `expect( ( await loadResumeSnapshot({ kind: 'eager', collectionId: collectionId, }) ).keySet, ).toEqu`,
          async () =>
            expect(
              (
                await loadResumeSnapshot({
                  kind: `eager`,
                  collectionId: collectionId,
                })
              ).keySet,
            ).toEqual({
              status: `incompatible`,
            }),
        )
      }
    } catch (error) {
      primaryFailure = error
    } finally {
      releaseInitialSnapshot()
      try {
        await collection?.cleanup()
      } catch (cleanupError) {
        if (primaryFailure === undefined) primaryFailure = cleanupError
      }
      closeDatabasePreservingPrimary(database, primaryFailure)
    }
  }

  oracleProperty({
    id: `sqlite-resume.startup-corpus`,
    law: {
      statement: `The existing fixed startup corpus reaches each baseline size and transition.`,
      authority: `Existing SQLite resume-snapshot contract and docs/contributing/oracle-coverage.md SQLite persistence owner.`,
      limits: `The unchanged seed1659 twelve-history generator calibration.`,
    },
    owns: [`src/sqlite-core-adapter.ts`],
    histories: [{ name: `startup corpus` }],
    driver: (history: { name: string }, observe) =>
      recordAssertionJudgment(
        `sqlite-resume.startup-corpus`,
        history,
        observe,
        () =>
          (() => {
            const histories = fc.sample(startupHistoryArbitrary, {
              seed: 1659,
              numRuns: 12,
            })
            oracleAssertion(
              `expect(new Set(histories.map(({ baselineSize }) => baselineSize))).toEqual( new Set([1, 2, 3]), )`,
              () =>
                expect(
                  new Set(histories.map(({ baselineSize }) => baselineSize)),
                ).toEqual(new Set([1, 2, 3])),
            )
            oracleAssertion(
              `expect(new Set(histories.map(({ transition }) => transition))).toEqual( new Set(['none', 'managed-in`,
              () =>
                expect(
                  new Set(histories.map(({ transition }) => transition)),
                ).toEqual(new Set([`none`, `managed-insert`, `raw-delete`])),
            )
          })(),
      ),
    model: recordedAssertionJudgment,
    check: forwardAssertionJudgment,
    timeout: 30000,
  })

  // A resume token may continue only the baseline that established its
  // previous token. This is the storage obligation of the optional source
  // progress protocol: a discontinuity invalidates resume evidence until an
  // authoritative replacement. It does not reject committed rows or order
  // opaque tokens. The independent model judges the edges since the last
  // replacement; ordinary metadata commits cannot erase a missing edge.
  type ProgressStep = {
    kind: `advance` | `stale` | `empty` | `snapshot` | `duplicate`
    pick: number
  }
  const progressSteps = fc.array(
    fc.record<ProgressStep>({
      kind: fc.constantFrom(
        `advance`,
        `stale`,
        `empty`,
        `snapshot`,
        `duplicate`,
      ),
      pick: fc.nat(3),
    }),
    { minLength: 3, maxLength: 16 },
  )
  const progressHistory = fc.record({
    legacySchema: fc.boolean(),
    steps: progressSteps,
  })
  type ProgressHistory = { legacySchema: boolean; steps: Array<ProgressStep> }
  async function runProgressHistory(
    { legacySchema, steps: history }: ProgressHistory,
    observe: (checkpoint: string, value: unknown) => void,
  ) {
    const database = new DatabaseSync(`:memory:`)
    let primary: unknown
    try {
      let adapter = new SQLiteCorePersistenceAdapter({
        driver: createDriver(database),
      })
      const target = {
        kind: `eager` as const,
        collectionId: `source-progress`,
      }
      if (legacySchema) {
        await adapter.loadResumeSnapshot(target)
        database.exec(
          `ALTER TABLE collection_version DROP COLUMN source_progress_incompatible`,
        )
        adapter = new SQLiteCorePersistenceAdapter({
          driver: createDriver(database),
        })
        await adapter.loadResumeSnapshot(target)
        observe(`reach`, `legacy source progress column added`)
      }
      const tokens = [`initial`]
      let current = `initial`
      // Model-only path: each edge must begin where its predecessor ended.
      let edges: Array<{ from: string; to: string }> = []
      const coherent = () =>
        edges.every(
          (edge, index) => index === 0 || edge.from === edges[index - 1]!.to,
        )
      const steps: Array<ProgressStep> = [
        { kind: `snapshot`, pick: 0 },
        ...history,
      ]
      for (const [index, step] of steps.entries()) {
        const wasCoherent = coherent()
        const previous =
          step.kind === `stale` || step.kind === `duplicate`
            ? tokens[step.pick % tokens.length]!
            : current
        const next =
          step.kind === `empty` || step.kind === `duplicate`
            ? current
            : `position-${index}`
        if (step.kind === `duplicate`)
          observe(`reach`, `duplicate source position`)
        if (step.kind === `snapshot`) {
          if (!wasCoherent) observe(`reach`, `replacement after discontinuity`)
          edges = [{ from: previous, to: next }]
        } else {
          if (previous !== current && next !== current)
            observe(`reach`, `discontinuous commit`)
          if (!wasCoherent && previous === current)
            observe(`reach`, `matching commit after discontinuity`)
          // Re-delivering the same source position is idempotent; it
          // contributes no new edge and cannot repair an earlier gap.
          if (next !== current) edges.push({ from: previous, to: next })
        }
        // The baseline adapter ignores this proposed optional field. Keeping
        // it on a structurally assignable transaction lets the pre-edit RED
        // reach the semantic comparison instead of failing type/setup.
        const tx = {
          txId: `progress-${index}`,
          term: 1,
          seq: index + 1,
          rowVersion: index + 1,
          truncate: step.kind === `snapshot`,
          sourceProgress: { key: `source-progress`, previous },
          mutations:
            step.kind === `empty`
              ? []
              : [
                  {
                    type: `insert` as const,
                    key: `row`,
                    value: { id: `row`, label: next },
                  },
                ],
          collectionMetadataMutations: [
            { type: `set` as const, key: `source-progress`, value: next },
          ],
        }
        await adapter.applyCommittedTx(target, tx)
        const observation = await adapter.loadResumeSnapshot(target)
        oracleAssertion(
          `source progress at step ${index}: ${JSON.stringify(steps.slice(0, index + 1))}`,
          () =>
            expect(
              observation.sourceProgressCompatible,
              `source progress at step ${index}: ${JSON.stringify(steps.slice(0, index + 1))}`,
            ).toBe(coherent()),
        )
        // Physical key integrity and source continuity are separate laws.
        // A broken source path must not quarantine an intact cached set.
        oracleAssertion(
          `expect(observation.keySet).toEqual({ status: 'consistent' })`,
          () => expect(observation.keySet).toEqual({ status: `consistent` }),
        )
        oracleAssertion(
          `expect( observation.collectionMetadata.find( ({ key }) => key === 'source-progress', )?.value, ).toB`,
          () =>
            expect(
              observation.collectionMetadata.find(
                ({ key }) => key === `source-progress`,
              )?.value,
            ).toBe(next),
        )
        current = next
        tokens.push(next)
      }
    } catch (error) {
      primary = error
    } finally {
      closeDatabasePreservingPrimary(database, primary)
    }
  }
  oracleProperty({
    id: `sqlite-resume.source-progress`,
    law: {
      statement: `A resume token follows a coherent baseline lineage until an authoritative replacement restores a discontinuity.`,
      authority: `Existing SQLite resume-snapshot contract and docs/contributing/oracle-coverage.md SQLite persistence owner.`,
      limits: `The unchanged bounded step grammar, legacy schema receiving path and original five reach obligations.`,
    },
    owns: [`src/sqlite-core-adapter.ts`],
    histories: {
      arbitrary: progressHistory,
      runs: 80,
      fixedSeeds: [2281],
      states: [
        `discontinuous commit`,
        `matching commit after discontinuity`,
        `replacement after discontinuity`,
        `duplicate source position`,
        `legacy source progress column added`,
      ],
      constructed: [
        {
          name: `existing source-progress reach sequence`,
          enters: [
            `discontinuous commit`,
            `matching commit after discontinuity`,
            `replacement after discontinuity`,
            `duplicate source position`,
            `legacy source progress column added`,
          ],
          build: (history: ProgressHistory) => ({
            legacySchema: true,
            steps: [
              { kind: `stale` as const, pick: 0 },
              { kind: `advance` as const, pick: 0 },
              { kind: `snapshot` as const, pick: 0 },
              { kind: `duplicate` as const, pick: 0 },
              ...history.steps,
            ].slice(0, 16),
          }),
        },
      ],
    },
    driver: (history: ProgressHistory, observe) =>
      recordAssertionJudgment(
        `sqlite-resume.source-progress`,
        history,
        observe,
        () => runProgressHistory(history, observe),
      ),
    model: recordedAssertionJudgment,
    check: forwardAssertionJudgment,
    timeout: 30000,
  })

  // The retired-storage and managed-claim checks compare production with independent
  // models of retained generations and claim intervals. The fixed and generated
  // cases share those checks. The startup grammar is the generator whose coverage
  // the fixed startup corpus calibrates.
  oracleProperty({
    id: `sqlite-resume.startup-generation`,
    law: {
      statement: `Local-only startup preserves its managed persisted baseline through the existing startup transitions.`,
      authority: `Existing SQLite resume-snapshot contract and docs/contributing/oracle-coverage.md SQLite persistence owner.`,
      limits: `The unchanged one-to-three-row startup grammar at held metadata and hydration snapshot cuts.`,
    },
    owns: [`src/sqlite-core-adapter.ts`],
    histories: {
      arbitrary: startupHistoryArbitrary,
      runs: 12,
      fixedSeeds: [1659],
    },
    driver: (history: Parameters<typeof assertStartupHistory>[0], observe) =>
      recordAssertionJudgment(
        `sqlite-resume.startup-generation`,
        history,
        observe,
        () => assertStartupHistory(history),
      ),
    model: recordedAssertionJudgment,
    check: forwardAssertionJudgment,
    timeout: 30000,
  })
})

// The ordinary committed-transaction work law extends this SQLite owner.
runOrdinaryTransactionWorkOracle()

/**
 * A native atomic subset read serves the same requested selection as the
 * ordinary native read. The optional atomic capability changes the read cut,
 * not the demand. Authority: HydrationPersistenceAdapter.loadSubsetsSnapshot
 * and LoadSubsetOptions' immutable request and cursor contracts.
 *
 * The independent selection uses numeric ranks and array sets. Cursor demand
 * keeps the complete boundary tie and limits only the following rows. Offset
 * demand keeps its ordinary slice. This scoped adapter law does not prescribe
 * which strategy an unrelated provider chooses for cursor/offset requests.
 */
type SelectionHistory = {
  route: `ordinary` | `atomic`
  demand: `cursor` | `offset`
  boundary: number
  descending: boolean
  limit: number
  offset: number
  tail: Array<number>
}
const selectionHistory = fc.record<SelectionHistory>({
  route: fc.constantFrom(`ordinary`, `atomic`),
  demand: fc.constantFrom(`cursor`, `offset`),
  boundary: fc.integer({ min: -5, max: 5 }),
  descending: fc.boolean(),
  limit: fc.integer({ min: 0, max: 2 }),
  offset: fc.integer({ min: 0, max: 2 }),
  tail: fc.array(fc.integer({ min: -6, max: 6 }), { maxLength: 5 }),
})
const selectionState = (history: SelectionHistory) =>
  `${history.route} ${history.demand} selection`
const selectionConstructions = ([`ordinary`, `atomic`] as const).flatMap(
  (route) =>
    ([`cursor`, `offset`] as const).map((demand) => ({
      name: `${route} ${demand} selection`,
      enters: [`${route} ${demand} selection`],
      build: (history: SelectionHistory): SelectionHistory => ({
        ...history,
        route,
        demand,
        limit: 1,
      }),
    })),
)
const selectionRows = (history: SelectionHistory) =>
  [
    history.boundary - 1,
    history.boundary,
    history.boundary,
    history.boundary + 1,
    ...history.tail,
  ].map((rank, index) => ({ id: `row-${index}`, group: `wanted`, rank }))
const selectionModel = (history: SelectionHistory) => {
  const rows = selectionRows(history).sort(
    (left, right) =>
      (history.descending ? right.rank - left.rank : left.rank - right.rank) ||
      left.id.localeCompare(right.id),
  )
  return history.demand === `offset`
    ? rows.slice(history.offset, history.offset + history.limit)
    : rows
        .filter((row) => row.rank === history.boundary)
        .concat(
          rows
            .filter((row) =>
              history.descending
                ? row.rank < history.boundary
                : row.rank > history.boundary,
            )
            .slice(0, history.limit),
        )
}
oracleProperty({
  id: `sqlite-resume.subset-selection`,
  law: {
    statement: `Ordinary and atomic native reads serve the authored cursor or offset demand at their return cut.`,
    authority: `HydrationPersistenceAdapter.loadSubsetsSnapshot and LoadSubsetOptions cursor/immutable-request contracts.`,
    limits: `One native in-memory SQLite Collection, scalar numeric ranks, a boundary tie, up to five generated extra rows, one predicate and order term. The separate atomic reload owner supplies multi-demand, peer interleaving and real host receiving cuts.`,
  },
  owns: [
    `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubsetUnscheduled`,
    `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadResumeSnapshotUnscheduled`,
  ],
  histories: {
    arbitrary: selectionHistory,
    runs: 16,
    fixedSeeds: [50075],
    states: selectionConstructions.flatMap(({ enters }) => enters),
    constructed: selectionConstructions,
  },
  model: selectionModel,
  driver: async (history, observe) => {
    const database = new DatabaseSync(`:memory:`)
    await withOracleCleanup(async () => {
      const adapter = new SQLiteCorePersistenceAdapter({
        driver: createDriver(database),
      })
      const target = { kind: `eager` as const, collectionId: `selection` }
      await adapter.applyCommittedTx(target, {
        txId: `selection-seed`,
        term: 1,
        seq: 1,
        rowVersion: 1,
        truncate: true,
        mutations: [
          ...selectionRows(history),
          { id: `excluded`, group: `other`, rank: history.boundary },
        ].map((value) => ({ type: `insert` as const, key: value.id, value })),
      })
      const options: LoadSubsetOptions = {
        where: new IR.Func(`eq`, [
          new IR.PropRef([`group`]),
          new IR.Value(`wanted`),
        ]),
        orderBy: [
          {
            expression: new IR.PropRef([`rank`]),
            compareOptions: {
              direction: history.descending ? `desc` : `asc`,
              nulls: `last`,
            },
          },
        ],
        limit: history.limit,
        ...(history.demand === `offset`
          ? { offset: history.offset }
          : {
              cursor: {
                whereCurrent: new IR.Func(`eq`, [
                  new IR.PropRef([`rank`]),
                  new IR.Value(history.boundary),
                ]),
                whereFrom: new IR.Func(history.descending ? `lt` : `gt`, [
                  new IR.PropRef([`rank`]),
                  new IR.Value(history.boundary),
                ]),
              },
            }),
      }
      const selected =
        history.route === `ordinary`
          ? await adapter.loadSubset(target, options)
          : await adapter.runInHydrationScope(async (scoped) => {
              if (!scoped.loadSubsetsSnapshot)
                throw new Error(`The native atomic subset receiver is absent`)
              return (
                await scoped.loadSubsetsSnapshot(target, {
                  subsets: [options],
                  rowKeys: [],
                })
              ).rows
            })
      observe(
        `selected rows at native return`,
        selected.map(({ value }) => value),
      )
      observe(`entered`, selectionState(history))
    }, [() => database.close()])
  },
  check: (history, trace, expected) => {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `selected rows at native return`,
    )?.value
    // Public selection is a set; the Collection reload owner observes its
    // subscriber fold separately. Sorting both by ID preserves wrong members.
    const byId = (rows: typeof expected) =>
      [...rows].sort((left, right) => left.id.localeCompare(right.id))
    if (
      !Array.isArray(actual) ||
      JSON.stringify(byId(actual)) !== JSON.stringify(byId(expected))
    )
      return violation(
        `native selection return`,
        `The returned rows do not serve ${selectionState(history)}`,
        `native subset selection`,
      )
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `entered` && value === selectionState(history),
      )
    )
      return violation(
        `native selection reach`,
        `The selected native entry did not return`,
        `native selection reach`,
      )
    return pass
  },
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `entered` ? [String(value)] : [],
    ),
  calibrations: [
    ...selectionConstructions.map((construction) => ({
      name: `selection cannot omit ${construction.name}`,
      history: { constructed: construction.name },
      law: `native selection reach`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `entered`),
    })),
    {
      name: `a cursor continuation cannot omit its boundary and next rows`,
      history: { constructed: `ordinary cursor selection` },
      law: `native subset selection`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((point) =>
          point.checkpoint === `selected rows at native return`
            ? { ...point, value: [] }
            : point,
        ),
    },
  ],
})

/**
 * A source deletion proves omission only while the physical key set remains
 * trustworthy. The authored source log is independent of physical storage.
 * A raw DELETE below is an invariant witness at the SQLite boundary: the real
 * trigger supplies incompatible key evidence. No fake contradictory evidence
 * response or invented provider policy supplies that premise.
 */
const prefixAuthorityHistory: fc.Arbitrary<PrefixAuthorityHistory> = fc.record(
  {
    loss: fc.constantFrom(...prefixLosses),
    key: fc.string({ minLength: 1, maxLength: 8 }),
    value: fc.integer(),
    olderEdges: fc.integer({ min: 0, max: 12 }),
    proofGap: fc.option(fc.integer({ min: 0, max: 130 }), { nil: undefined }),
    additionalMissing: fc.option(
      fc.constantFrom(`tracked` as const, `unproven` as const),
      { nil: undefined },
    ),
  },
  { requiredKeys: [`loss`, `key`, `value`, `olderEdges`] },
)
oracleProperty({
  id: `sqlite-resume.source-prefix-authority`,
  law: {
    statement: `A durable source-prefix omission proof cannot credit an earlier deletion after reinsertion and untracked physical loss; a tracked later deletion remains valid evidence.`,
    authority: `SyncPersistenceCapabilityV1.resumeSnapshot.hasAppliedSourcePrefix, source progress token in the glossary, and the November 25 source-publication decision in issue-2209-investigation.md.`,
    limits: `Native SQLite, one repeated string key plus an optional tracked or unproven missing key, up to twelve irrelevant older entries and 130 empty advances inside the required prefix. Exact-token identity without missing keys is separate. Rows, UTF-8 bytes and query batches are measurements with no numeric work law. Browser/SDK callback recovery remains a separate receiving obligation.`,
  },
  owns: [
    `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.hasAppliedSourcePrefix`,
  ],
  histories: {
    arbitrary: prefixAuthorityHistory,
    fixedSeeds: [50076],
    runs: 16,
    states: [
      ...prefixLosses,
      ...prefixDeepConstructions.map(({ name }) => name),
    ],
    constructed: [
      ...prefixLosses.map((loss) => ({
        name: loss,
        enters: [loss],
        build: (history: PrefixAuthorityHistory): PrefixAuthorityHistory => ({
          ...history,
          loss,
          proofGap: undefined,
          additionalMissing: undefined,
        }),
      })),
      ...prefixDeepConstructions.map((profile) => ({
        name: profile.name,
        enters: [profile.name],
        build: (history: PrefixAuthorityHistory): PrefixAuthorityHistory => ({
          ...history,
          loss: profile.loss,
          proofGap:
            profile.center -
            (profile.additionalMissing === `tracked` ? 4 : 3) +
            ((history.proofGap ?? history.olderEdges) % 5) -
            2,
          additionalMissing: profile.additionalMissing,
        }),
      })),
    ],
  },
  model: prefixAuthorityModel,
  driver: async (history, observe) => {
    const database = new DatabaseSync(`:memory:`)
    const result =
      await retainOracleCleanupObservation<PrefixAuthorityResult>(async () => {
        const reads = createSourcePrefixReadRecorder(createDriver(database))
        const adapter = new SQLiteCorePersistenceAdapter({
          driver: reads.driver,
        })
        const target = {
          kind: `eager` as const,
          collectionId: `prefix-authority`,
        }
        const progressKey = `oracle:source-prefix`
        let seq = 0
        let token: string | undefined
        const commit = async (
          next: string,
          kind: `insert` | `delete` | `empty`,
          truncate = false,
          keys: ReadonlyArray<string> = [history.key],
        ) => {
          const previous = token
          seq++
          await adapter.applyCommittedTx(target, {
            txId: `prefix-${seq}`,
            term: 1,
            seq,
            rowVersion: seq,
            truncate,
            sourceProgress: { key: progressKey, previous },
            collectionMetadataMutations: [
              { type: `set`, key: progressKey, value: next },
            ],
            mutations:
              kind === `empty`
                ? []
                : keys.map((key) => ({
                    type: kind,
                    key,
                    value: { id: key, value: history.value },
                  })),
          })
          token = next
        }
        await commit(`old-0`, `insert`, true, [
          history.key,
          ...(history.additionalMissing === `tracked`
            ? [prefixAdditionalKey(history)]
            : []),
        ])
        for (let index = 0; index < history.olderEdges; index++)
          await commit(`old-${index + 1}`, `empty`)
        const from = token!
        const fromSeq = seq
        await commit(`deleted`, `delete`)
        await commit(`reinserted`, `insert`)
        if (history.loss === `tracked-delete`)
          await commit(`deleted-again`, `delete`)
        // Empty advances sit inside the required prefix. Separate requested
        // deletion witnesses span this distance without changing their law.
        const gapStart = seq
        for (let index = 0; index < (history.proofGap ?? 0); index++)
          await commit(`gap-${index}`, `empty`)
        const gapEnd = seq
        let extraDeletionSeq = -1
        if (history.additionalMissing === `tracked`) {
          await commit(`extra-deleted`, `delete`, false, [
            prefixAdditionalKey(history),
          ])
          extraDeletionSeq = seq
        }
        if (history.loss === `raw-after-reinsert`)
          database
            .prepare(
              `DELETE FROM "${createPersistedTableName(target.collectionId, `c`)}" WHERE key = ?`,
            )
            .run(encodePersistedStorageKey(history.key))
        const snapshot = await adapter.loadResumeSnapshot(target)
        reads.start()
        const missingKeys = prefixRequestedKeys(history)
        const proof = await adapter.hasAppliedSourcePrefix(target, {
          metadataKey: progressKey,
          from,
          through: `deleted`,
          missingKeys,
        })
        const readWork = reads.stop()
        const exactIdentity = await adapter.hasAppliedSourcePrefix(target, {
          metadataKey: progressKey,
          from: token!,
          through: token!,
          missingKeys: [],
        })
        return {
          proof,
          exactIdentity,
          keyEvidence: snapshot.keySet.status,
          sourceCompatible: snapshot.sourceProgressCompatible,
          present: snapshot.rows.some(({ key }) => key === history.key),
          ...readWork,
          chain: {
            relevantRows: Number(
              (
                await reads.driver.query<{ count: number }>(
                  `SELECT COUNT(*) AS count FROM applied_tx WHERE collection_id = ? AND term = 1 AND seq > ?`,
                  [target.collectionId, fromSeq],
                )
              )[0]!.count,
            ),
            committedGapRows: Number(
              (
                await reads.driver.query<{ count: number }>(
                  `SELECT COUNT(*) AS count FROM applied_tx WHERE collection_id = ? AND term = 1 AND seq > ? AND seq <= ?`,
                  [target.collectionId, gapStart, gapEnd],
                )
              )[0]!.count,
            ),
            missingKeys,
            extraDeletionRows: Number(
              (
                await reads.driver.query<{ count: number }>(
                  `SELECT COUNT(*) AS count FROM applied_tx WHERE collection_id = ? AND term = 1 AND seq = ?`,
                  [target.collectionId, extraDeletionSeq],
                )
              )[0]!.count,
            ),
          },
          reached: history.loss,
        } satisfies PrefixAuthorityResult
      }, [() => database.close()])
    observe(`source-prefix proof return`, result)
  },
  check: (history, trace, expected) => {
    const difference = checkPrefixAuthority(
      history,
      trace[0]?.value as PrefixAuthorityResult | undefined,
      expected,
    )
    return withReceivingDiagnostics(
      difference
        ? violation(
            difference.checkpoint,
            difference.difference,
            difference.law,
          )
        : pass,
      (trace[0]?.value as PrefixAuthorityResult | undefined)?.cleanupErrors ??
        [],
    )
  },
  reached: (history, trace) =>
    prefixAuthorityReached(
      history,
      trace[0]?.value as PrefixAuthorityResult | undefined,
    ),
  calibrations: [
    ...[
      ...prefixLosses,
      ...prefixDeepConstructions.map(({ name }) => name),
    ].map((state) => ({
      name: `source-prefix cannot omit ${state}`,
      history: { constructed: state },
      law: `source-prefix reach`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((point) => ({
          ...point,
          value: {
            ...(point.value as PrefixAuthorityResult),
            reached: undefined,
          },
        })),
    })),
    {
      name: `physical loss cannot acquire tracked-deletion authority`,
      history: { constructed: `tracked-delete` },
      law: `source-prefix omission authority`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((point) => ({
          ...point,
          value: { ...(point.value as PrefixAuthorityResult), proof: false },
        })),
    },
    {
      name: `a deep valid prefix cannot be refused at a retrieval boundary`,
      history: { constructed: `deep valid proof near 64` },
      law: `source-prefix omission authority`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((point) => ({
          ...point,
          value: { ...(point.value as PrefixAuthorityResult), proof: false },
        })),
    },
    {
      name: `a deep proof cannot omit an unproven missing key`,
      history: { constructed: `deep missing-key refusal near 128` },
      law: `source-prefix omission authority`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((point) => ({
          ...point,
          value: { ...(point.value as PrefixAuthorityResult), proof: true },
        })),
    },
    // The earlier deletion is still in the prefix, but the key came back.
    // Crediting it as an omission proof is the stale-membership mistake the
    // law names, with or without the later physical loss.
    ...([`present-after-reinsert`, `raw-after-reinsert`] as const).map(
      (loss) => ({
        name: `an earlier deletion cannot prove omission after ${loss}`,
        history: { constructed: loss },
        law: `source-prefix omission authority`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((point) => ({
            ...point,
            value: { ...(point.value as PrefixAuthorityResult), proof: true },
          })),
      }),
    ),
  ],
})

// Shared guarded-slot law and its native SQLite receiving driver.
registerGuardedSourceSlot(
  async (history) => {
    const database = new DatabaseSync(`:memory:`)
    return retainOracleCleanupObservation<GuardCollisionResult>(
      () => recordGuardedSourceSlot(history, createDriver(database)),
      [() => database.close()],
    )
  },
  {
    id: `sqlite-resume.guarded-source-slot`,
    owns: [
      `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.applyCommittedTxInternal`,
      `src/persisted.ts#SingleProcessCoordinator.requestApplyCommittedTx`,
    ],
  },
)

// The selected upgrade policy is an explicit schema reset. Frozen old bytes
// include an ordinary record that the new decoder would reinterpret as a tag.
// At the first new-schema read, this collection must be empty and all its old
// registry/physical indexes gone. Another collection must survive. Re-seeding
// then preserves the marker record, and a same-schema reopen must retain it.
// This reset/re-seed history does not claim lossless old-byte migration.

// Cross-boundary source certification reuses its explicit provider-fold model;
// it does not change the adapter continuity model above.
registerSeedContinuationProperty({
  id: `sqlite-resume.seed-continuation`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.readSourceProgress`,
    `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
  ],
  driver: runSeedContinuation,
  calibrations: seedContinuationReceivingCalibrations,
})
