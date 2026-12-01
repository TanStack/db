/** Real SQLite and one active source demand during scoped recovery. An
 * off-demand peer write cannot retire a row supplied by the current source.
 * A notice gap is allowed to prompt another source answer. It cannot justify
 * losing the row before that answer exists. */
import { fc } from '@fast-check/vitest'
import { createCollection } from '@tanstack/db'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import {
  SQLiteCorePersistenceAdapter,
  SingleProcessCoordinator,
  persistedCollectionOptions,
} from '../src'
import { createSerializedNodeSqliteDriver } from './helpers/node-sqlite-driver'
import { filterQuery } from './helpers/demand-coverage-driver'
import {
  atPersistedOracleCheckpoint,
  createCoordinatorHarness,
  createEventGate,
} from './persisted-support'
import type { Row } from './helpers/demand-coverage-driver'
import type {
  PersistedCollectionCoordinator,
  PersistedStorageTarget,
} from '../src'
import type { SyncConfig } from '@tanstack/db'

const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)
const law = `scoped recovery holds an applied demand row`
const notices = [`contiguous`, `gap`] as const
const arbitrary = fc.record({
  notice: fc.constantFrom(...notices),
  rank: fc.nat(50),
})
type History =
  typeof arbitrary extends fc.Arbitrary<infer Value> ? Value : never
const state = (notice: History[`notice`]) =>
  `a ${notice} peer notice reaches an active recovered demand`

async function recordScopedNotice({ notice, rank }: History) {
  const database = new DatabaseSync(`:memory:`)
  const adapter = new SQLiteCorePersistenceAdapter({
    driver: createSerializedNodeSqliteDriver(database),
    schemaVersion: 1,
    pullSinceReloadThreshold: 0,
  })
  const bus = createCoordinatorHarness()
  const local = new SingleProcessCoordinator()
  const registerAdapter = local.setAdapterForCollection.bind(local)
  const coordinator: PersistedCollectionCoordinator = Object.assign(local, {
    subscribe: bus.subscribe,
  })
  let target: Extract<PersistedStorageTarget, { kind: `managed` }> | undefined
  coordinator.setAdapterForCollection = (
    storageCollectionId,
    _adapter,
    claimId,
  ) => {
    registerAdapter(storageCollectionId, _adapter)
    if (claimId) target = { kind: `managed`, storageCollectionId, claimId }
  }
  let pulled = false
  coordinator.pullSince = async (_id, version) => {
    if (!target) throw new Error(`No current SQLite storage claim`)
    pulled = true
    return {
      type: `rpc:pullSince:res`,
      rpcId: `recovered-demand-gap`,
      ok: true,
      ...position,
      ...(await adapter.pullSince(target, version)),
    }
  }
  let position = { latestTerm: 0, latestSeq: 0 }
  let source!: Parameters<SyncConfig<Row, string>[`sync`]>[0]
  const started = createEventGate()
  const loadStarted = createEventGate()
  const releaseLoads = createEventGate()
  const releaseLaterLoad = createEventGate()
  let firstLoad = true
  const fresh = { id: `fresh`, group: `a`, rank, value: `provider` }
  const collection = createCollection(
    persistedCollectionOptions<Row, string>({
      id: `peer-scoped-recovery`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync: (params) => {
          source = params
          started.resolve()
          params.markReady()
          return {
            loadSubset: () => {
              if (!firstLoad) return releaseLaterLoad.promise
              firstLoad = false
              loadStarted.resolve()
              return releaseLoads.promise
            },
          }
        },
      },
      persistence: { adapter, coordinator },
    }),
  )
  const query = filterQuery(collection, `a`)
  return withOracleCleanup(async () => {
    collection.startSyncImmediate()
    await atPersistedOracleCheckpoint(
      started.promise,
      `on-demand source opened`,
    )
    const recovery = source.metadata?.persistence?.startScopedRecovery
    if (!recovery) throw new Error(`The source has no scoped recovery`)
    await atPersistedOracleCheckpoint(recovery(), `scoped recovery opened`)
    const ready = query.preload()
    void ready.catch(() => undefined)
    await atPersistedOracleCheckpoint(
      loadStarted.promise,
      `fresh source was asked for the demand`,
    )
    source.begin()
    source.write({ type: `insert`, value: fresh })
    await atPersistedOracleCheckpoint(
      Promise.resolve(source.commit()),
      `fresh row applied`,
    )
    releaseLoads.resolve()
    await atPersistedOracleCheckpoint(ready, `fresh demand settled`)
    const before = collection.get(fresh.id)?.rank
    if (!target) throw new Error(`No rotated SQLite storage claim`)
    const snapshot = await adapter.loadResumeSnapshot(target, {
      includeRows: false,
    })
    const writes = notice === `gap` ? 2 : 1
    const term = snapshot.latestTerm || 1
    for (let offset = 1; offset <= writes; offset++) {
      const peer = { ...fresh, id: `peer-${offset}`, group: `b` }
      await adapter.applyCommittedTx(target, {
        txId: peer.id,
        term,
        seq: snapshot.latestSeq + offset,
        rowVersion: snapshot.latestRowVersion + offset,
        mutations: [{ type: `insert`, key: peer.id, value: peer }],
      })
    }
    position = { latestTerm: term, latestSeq: snapshot.latestSeq + writes }
    const peer = { ...fresh, id: `peer-${writes}`, group: `b` }
    bus.emit(
      {
        type: `tx:committed`,
        term,
        seq: position.latestSeq,
        txId: peer.id,
        latestRowVersion: snapshot.latestRowVersion + writes,
        requiresFullReload: false,
        changedRows: [{ key: peer.id, value: peer }],
        deletedKeys: [],
      },
      `remote-node`,
      target.storageCollectionId,
    )
    const scan = source.metadata?.persistence?.scanPersistedRows
    if (!scan) throw new Error(`The source has no persisted scan`)
    const durable = await atPersistedOracleCheckpoint(
      scan(),
      `peer notice turn and durable peer row`,
    )
    return {
      before,
      pulled,
      peerDurable: durable.some(({ key }) => key === peer.id),
      after: collection.get(fresh.id)?.rank,
      query: query.toArray.map((row) => row.id),
      error: collection.health.error?.message,
    }
  }, [
    releaseLoads.resolve,
    releaseLaterLoad.resolve,
    () => query.cleanup(),
    () => collection.cleanup(),
    () => database.close(),
  ])
}

type Result = Awaited<ReturnType<typeof recordScopedNotice>>

oracleProperty({
  id: `persistence.scoped-recovery-peer-publication`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  law: {
    statement: `A peer write outside an active demand preserves its applied source row during scoped recovery.`,
    authority: `The scoped recovery contract in Electric collection cleanup and resume safety and applied settlement in the persisted acquisition law.`,
    limits: `One local owner, real SQLite, one predicate, controlled peer notice, and no newer source answer.`,
  },
  histories: {
    arbitrary,
    runs: 3,
    fixedSeeds: [2139],
    states: notices.map(state),
    constructed: notices.map((notice) => ({
      name: state(notice),
      enters: [state(notice)],
      build: (history: History) => ({ ...history, notice }),
    })),
  },
  model: (history) => history.rank,
  driver: async (history, observe) =>
    observe(`peer notice`, await recordScopedNotice(history)),
  reached: (history, trace) => {
    const result = trace[0]?.value as Result | undefined
    return result?.before === history.rank &&
      result.peerDurable &&
      result.pulled === (history.notice === `gap`)
      ? [state(history.notice)]
      : []
  },
  check: (_history, trace, rank) => {
    const result = trace[0]?.value as Result | undefined
    if (
      result?.after !== rank ||
      result.query.length !== 1 ||
      result.query[0] !== `fresh` ||
      result.error
    )
      return violation(
        `recovered demand after unrelated peer write`,
        JSON.stringify(result),
        law,
      )
    return pass
  },
})
