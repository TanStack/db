import { DbClient, collectionOptions } from '@tanstack/db'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import {
  SQLiteCorePersistenceAdapter,
  persistedCollectionOptions,
} from '../src'
import { createSerializedNodeSqliteDriver } from './helpers/node-sqlite-driver'
import { seedContinuationModel } from './source-progress-seed-continuation-oracle'
import type { SyncConfig } from '@tanstack/db'
import type {
  SeedContinuationDriver,
  SeedContinuationObservedRow,
} from './source-progress-seed-continuation-oracle'

const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)
let run = 0

/** Real SQLite + persisted sync capability; no provider behavior is mocked. */
export const runSeedContinuation: SeedContinuationDriver = async (history) => {
  const database = new DatabaseSync(`:memory:`)
  const cleanup: Array<() => unknown> = [() => database.close()]
  return retainOracleCleanupObservation(async () => {
    const adapter = new SQLiteCorePersistenceAdapter({
      driver: createSerializedNodeSqliteDriver(database),
      sourceProgressAdmission: true,
    })
    const id = `source-progress-seed-continuation-${run++}`
    const target = { kind: `eager` as const, collectionId: id }
    const key = `probe:source-progress`
    // The model's pure authored provider fixture supplies input events only.
    // No Collection observation determines their values or complete result.
    const expected = seedContinuationModel(history)
    await adapter.applyCommittedTx(target, {
      txId: `provider-baseline`,
      term: 1,
      seq: 1,
      rowVersion: 1,
      truncate: true,
      mutations: [{ type: `insert`, key: 1, value: expected.initial }],
      sourceProgress: { key, previous: undefined },
      collectionMetadataMutations: [
        { type: `set`, key, value: expected.previous },
      ],
    })
    // SyncConfig.write uses the declared row type in both update modes. This
    // fixture declares a optional at that input boundary so { id, b } is a
    // legal partial message. Actual missing a stays observable to the model;
    // it is never supplied by the fixture or asserted to be a complete row.
    let source!: Parameters<
      SyncConfig<SeedContinuationObservedRow, number>[`sync`]
    >[0]
    const client = new DbClient()
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<SeedContinuationObservedRow, number>({
          id,
          getKey: (row) => row.id,
          sync: {
            rowUpdateMode: `partial`,
            sync: (params) => {
              source = params
              params.markReady()
            },
          },
          persistence: { adapter },
        }),
      ),
    )
    cleanup.unshift(() => collection.cleanup())
    await collection.preload()
    const hydrate = () => {
      if (history.seed !== `none`)
        client.hydrate({
          collections: [
            { collectionId: id, rows: [{ key: 1, value: expected.seed }] },
          ],
        })
    }
    if (history.timing === `before-restore`) hydrate()
    const resume = source.metadata?.persistence?.resumeSnapshot
    if (!resume?.readSourceProgress || !resume.expectSourceProgress)
      throw new Error(
        `source-progress capability missing at continuation fixture`,
      )
    const predecessor = await resume.readSourceProgress(key, true)
    if (history.timing === `after-startup`) hydrate()
    const beforeRow = collection.get(1)
    const before = {
      ...predecessor,
      row: beforeRow && { id: beforeRow.id, a: beforeRow.a, b: beforeRow.b },
    }
    const continuation = predecessor.compatible
      ? (`partial` as const)
      : (`replacement` as const)
    source.begin(
      continuation === `replacement` ? { snapshot: true } : undefined,
    )
    resume.expectSourceProgress({
      key,
      previous: predecessor.token,
      guard: continuation === `partial`,
    })
    // A source collaborator consumes compatibility: resume with the actual
    // partial suffix, or fetch a complete authoritative provider snapshot.
    // D13's provisional row is observed before either permitted continuation.
    if (continuation === `partial`)
      source.write({ type: `update`, value: { id: 1, b: expected.complete.b } })
    else source.write({ type: `insert`, value: expected.complete })
    source.metadata!.collection.set(key, expected.next)
    await Promise.resolve(source.commit())
    // This transaction contains the source.write above. Record its actual
    // applied receipt before the final read can advance external work.
    const sourceCompletion = [{ event: `applied` as const, writes: 1 }]
    const durable = await adapter.loadResumeSnapshot(target)
    const afterRow = collection.get(1)
    return {
      cleanupErrors: [] as ReadonlyArray<string>,
      sourceCompletion,
      continuation,
      before,
      after: {
        token: durable.collectionMetadata.find((entry) => entry.key === key)
          ?.value as string | undefined,
        compatible: durable.sourceProgressCompatible,
        rows: durable.rows.map(
          ({ value }) => value as SeedContinuationObservedRow,
        ),
        publicRow: afterRow && {
          id: afterRow.id,
          a: afterRow.a,
          b: afterRow.b,
        },
      },
    }
  }, cleanup)
}
