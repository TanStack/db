// @vitest-environment node
/**
 * D13 permits a held DbClient seed to differ from storage at restore. These
 * probes record that allowed cut and the later partial continuation. The
 * generated judgment lives in source-progress-seed-continuation-oracle.ts:
 * compatible source evidence must describe the complete provider result.
 */
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { DbClient, collectionOptions } from '@tanstack/db'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import {
  SQLiteCorePersistenceAdapter,
  persistedCollectionOptions,
} from '../src'
import { createSerializedNodeSqliteDriver } from './helpers/node-sqlite-driver'
import { runSeedContinuation } from './source-progress-seed-continuation-driver'
import { seedContinuationModel } from './source-progress-seed-continuation-oracle'
import type { SyncConfig } from '@tanstack/db'

type Row = { id: number; value: number }

it(`records a held hydration seed at a compatible source-progress restore`, async () => {
  const database = new DatabaseSync(`:memory:`)
  const adapter = new SQLiteCorePersistenceAdapter({
    driver: createSerializedNodeSqliteDriver(database),
    sourceProgressAdmission: true,
  })
  const id = `source-progress-seed-restore-probe`
  const target = { kind: `eager` as const, collectionId: id }
  const key = `probe:source-progress`
  const before = `prefix-0`
  const after = `prefix-1`
  await adapter.applyCommittedTx(target, {
    txId: `initial`,
    term: 1,
    seq: 1,
    rowVersion: 1,
    truncate: true,
    mutations: [{ type: `insert`, key: 1, value: { id: 1, value: 1 } }],
    sourceProgress: { key, previous: undefined },
    collectionMetadataMutations: [{ type: `set`, key, value: before }],
  })
  const client = new DbClient()
  let source!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const collection = client.collection(
    collectionOptions(
      persistedCollectionOptions<Row, number>({
        id,
        getKey: (row) => row.id,
        sync: {
          sync: (params) => {
            source = params
            params.markReady()
          },
        },
        persistence: { adapter },
      }),
    ),
  )
  await withOracleCleanup(async () => {
    await collection.preload()
    client.hydrate({
      collections: [
        { collectionId: id, rows: [{ key: 1, value: { id: 1, value: 100 } }] },
      ],
    })
    expect(collection.get(1)?.value).toBe(100)
    await adapter.applyCommittedTx(target, {
      txId: `peer-prefix`,
      term: 1,
      seq: 2,
      rowVersion: 2,
      mutations: [{ type: `update`, key: 1, value: { id: 1, value: 2 } }],
      sourceProgress: { key, previous: before },
      collectionMetadataMutations: [{ type: `set`, key, value: after }],
    })
    const restore =
      source.metadata?.persistence?.resumeSnapshot.readSourceProgress
    if (!restore) throw new Error(`source progress restore capability missing`)
    const result = await restore(key, true)
    const durable = await adapter.loadResumeSnapshot(target)
    // These assertions establish only the probe premise, not seed precedence.
    expect(result.token).toBe(after)
    expect(durable.rows[0]?.value).toEqual({ id: 1, value: 2 })
    console.info(
      `SOURCE_PROGRESS_SEED_AUTHORITY_PROBE ${JSON.stringify({
        result,
        publicRow: collection.get(1),
        acceptedRow: collection.base.get(1),
        durableRow: durable.rows[0],
      })}`,
    )
  }, [() => collection.cleanup(), () => database.close()])
})

// A differing public restore row is allowed by D13. The next partial write is
// the distinguishing observation: record its durable row and certificate
// against the provider fold, also when the seed arrives after startup.
it.each([`before-restore`, `after-startup`] as const)(
  `records seed contamination at a partial continuation after %s`,
  async (timing) => {
    const history = {
      timing,
      seed: `different` as const,
      a: 2,
      b: 0,
      seedDifference: 3,
      change: 1,
    }
    const result = await runSeedContinuation(history)
    const provider = seedContinuationModel(history)
    if (result.before.compatible)
      expect(result.before.token).toBe(provider.previous)
    expect(result.before.row).toEqual(provider.seed)
    console.info(
      `SOURCE_PROGRESS_SEED_CONTINUATION_PROBE ${JSON.stringify({
        history,
        result,
        completeProviderRow: provider.complete,
        completeProviderToken: provider.next,
      })}`,
    )
  },
)
